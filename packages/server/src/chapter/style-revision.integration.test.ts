/**
 * S2-AI-04 真库集成测试：文风修订 + diff + 剧情不变式 + 单独计量 + 仿写优化。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGateway, ChatRequest, ChatResult } from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('style-revise-it', 'error');

const NEGATIVE = ['总之', '综上所述', '命运的车轮', '不禁感叹', '毫无疑问'];
const BEFORE = [
  '总之，林晚打开抽屉。',
  '综上所述，沈鸦离开档案馆。命运的车轮转动。',
  '她不禁感叹：毫无疑问，这是一场骗局（第 3 封信）。',
].join('\n\n');
const AFTER = [
  '林晚打开抽屉。',
  '沈鸦离开档案馆。',
  '她心里一沉：这是一场骗局（第 3 封信）。',
].join('\n\n');
const PLOT_CHANGED = [
  '林晚打开抽屉。',
  '沈鸦杀死了一只猫。',
  '她心里一沉：这是一场骗局（第 3 封信）。',
].join('\n\n');

let db: TestDb;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let chapterId = '';

let reviserMode: 'ok' | 'plot' = 'ok';
const lastRequests: ChatRequest[] = [];

function reviserGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'reviser',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      lastRequests.push(request);
      return {
        text: reviserMode === 'plot' ? PLOT_CHANGED : AFTER,
        usage: { tokensIn: 800, tokensOut: 900 },
        finishReason: 'stop',
        model: 'reviser',
        ttftMs: null,
        durationMs: 2,
      };
    },
  };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-style-revise-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '文风修订作品' });
  workId = work.work.id;
  const chapter = await chapters.createChapter({ workId, chapterNo: 1, title: '雨停之后' });
  chapterId = chapter.id;
  await chapters.saveVersion({ chapterId, body: BEFORE, origin: 'import' });

  const bible = await db.pool.query<{ id: string }>(
    'INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING id',
    [workId],
  );
  const bibleId = bible.rows[0]?.id as string;
  await db.pool.query(
    `INSERT INTO bible_characters (bible_id, name, role) VALUES ($1, '林晚', '主角'), ($1, '沈鸦', '神秘人')`,
    [bibleId],
  );

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    authoringStore: authoring,
    store: chapters,
    reviserGatewayFactory: reviserGateway,
  });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-AI-04 文风修订', () => {
  it('命中 5 处 → 修订稿 + diff + 不变式通过；待合并 → 逐章确认合并；单独计量', async () => {
    const result = (await runtime.reviseChapterStyle(chapterId, {
      negativePhrases: NEGATIVE,
      styleHints: ['短句为主'],
    })) as {
      mode: string;
      generationId: string;
      revisionId: string;
      pendingVersionId: string;
      diff: { changedLines: number };
      style: { negativeHitsBefore: number; negativeHitsAfter: number };
      invariant: { ok: boolean };
    };
    expect(result.mode).toBe('auto');
    expect(result.style.negativeHitsBefore).toBe(5);
    expect(result.style.negativeHitsAfter).toBe(0);
    expect(result.diff.changedLines).toBeGreaterThan(0);
    expect(result.invariant.ok).toBe(true);

    // 待合并版本存在，且正文未被覆盖
    const pendingList = await chapters.listPendingRevisions(chapterId);
    expect(pendingList.map((item) => item.id)).toContain(result.pendingVersionId);
    const current = await chapters.getChapterDetail(chapterId);
    expect(current?.currentVersion?.body).toBe(BEFORE);

    // 修订单独计量：generation.kind=revise + usage_ledger 行
    const generation = await chapters.getGeneration(result.generationId);
    expect(generation?.kind).toBe('revise');
    expect(generation?.usage.tokensIn).toBe(800);
    const usage = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM usage_ledger WHERE generation_id = $1',
      [result.generationId],
    );
    expect(usage.rows[0]?.n).toBe(1);

    // 逐章确认：合并后章节指针推进
    const merged = await runtime.mergeRevision(chapterId, result.pendingVersionId, { body: AFTER });
    expect((merged.chapter as { currentVersionId: string }).currentVersionId).toBe(
      (merged.version as { id: string }).id,
    );

    const revisions = (await runtime.listStyleRevisions(chapterId)) as {
      items: { id: string; resultVersionId: string | null; accepted: boolean | null }[];
    };
    const row = revisions.items.find((item) => item.id === result.revisionId);
    expect(row?.resultVersionId).toBe(result.pendingVersionId);
  });

  it('故意改剧情 → 422 E_PLOT_CHANGED，记 plot_changed 与拒绝记录，不产出待合并版本', async () => {
    reviserMode = 'plot';
    const before = (await chapters.listPendingRevisions(chapterId)).length;
    await expect(
      runtime.reviseChapterStyle(chapterId, { negativePhrases: NEGATIVE }),
    ).rejects.toMatchObject({ code: 'E_PLOT_CHANGED' });

    const after = (await chapters.listPendingRevisions(chapterId)).length;
    expect(after).toBe(before);

    const revisions = (await runtime.listStyleRevisions(chapterId)) as {
      items: { accepted: boolean | null; rejectReason: string | null }[];
    };
    const rejected = revisions.items.find((item) => item.accepted === false);
    expect(rejected?.rejectReason).toBe('plot_changed');

    const events = await db.pool.query<{ props_json: Record<string, unknown> }>(
      "SELECT props_json FROM events WHERE work_id = $1 AND name = 'style_revision_rejected' ORDER BY ts DESC LIMIT 1",
      [workId],
    );
    expect(events.rows[0]?.props_json.plot_changed).toBe(true);
    reviserMode = 'ok';
  });

  it('仿写优化（FR-12.5）：kind=revise + 样本进入提示词 + 待合并', async () => {
    lastRequests.length = 0;
    const result = (await runtime.reviseChapterStyle(chapterId, {
      mode: 'imitation',
      styleSample: '参考文风：短句。少形容词。',
      negativePhrases: NEGATIVE,
    })) as { mode: string; pendingVersionId: string };
    expect(result.mode).toBe('imitation');
    const prompt = lastRequests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(prompt).toContain('参考文风：短句。少形容词。');
    const pending = await chapters.listPendingRevisions(chapterId);
    expect(pending.map((item) => item.id)).toContain(result.pendingVersionId);
  });

  it('未配置修订模型 → 503 E_KEY_MISSING', async () => {
    const bare = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: false, dataDir },
      logger,
      pool: db.pool as never,
      authoringStore: authoring,
      store: chapters,
    });
    await expect(bare.reviseChapterStyle(chapterId, {})).rejects.toMatchObject({
      code: 'E_KEY_MISSING',
    });
    await bare.drain();
  });
});
