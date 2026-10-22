/**
 * S2-AI-03 真库集成测试：LLM 语义层 / 忽略回流 / 撤销 / 人工判定校准。
 *
 * 验收：
 * - 5 条语义矛盾 ≥4 条被检出，且每条带双方依据；
 * - 重复复检不产生重复（issue_key 去重）；
 * - 忽略必须 reason（缺失 400），忽略后同键不再提示，可撤销；
 * - 校准导入回写 consistency_issues（TP→resolved / FP→ignored）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import type { ChatGateway, ChatResult } from '@novel/ai-engine';
import {
  createAuthoringStore,
  createChapterStore,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('llm-check-it', 'error');

let db: TestDb;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';

let workId = '';
let chapterId = '';

function issuesJson(count: number): string {
  return JSON.stringify({
    issues: Array.from({ length: count }, (_, index) => ({
      dimension: index % 2 === 0 ? 'char' : 'timeline',
      severity: 'warn',
      quote: `当前稿第 ${String(index + 1)} 处原文`,
      evidence: { left: `设定依据 ${String(index + 1)}`, right: `正文依据 ${String(index + 1)}` },
    })),
  });
}

/** 每次调用都返回 5 条（用于验证去重与忽略回流）。 */
function checkerGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'checker',
    async streamChat(): Promise<ChatResult> {
      return {
        text: issuesJson(5),
        usage: { tokensIn: 100, tokensOut: 80 },
        finishReason: 'stop',
        model: 'checker',
        ttftMs: null,
        durationMs: 1,
      };
    },
  };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-llm-check-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: 'LLM 校验作品' });
  workId = work.work.id;
  const chapter = await chapters.createChapter({ workId, chapterNo: 1, title: '雨停之后' });
  chapterId = chapter.id;
  await chapters.saveVersion({
    chapterId,
    body: '林晚站在档案馆门口。她昨天已经离开了这座城市。',
    origin: 'import',
  });
  // 设定圣经：与正文冲突（人在档案馆 vs 昨天已离开）
  const bible = await db.pool.query<{ id: string }>(
    'INSERT INTO story_bible (work_id, version) VALUES ($1, 1) RETURNING id',
    [workId],
  );
  const bibleId = bible.rows[0]?.id as string;
  await db.pool.query(
    `INSERT INTO bible_characters (bible_id, name, role, identity, traits, notes)
     VALUES ($1, '林晚', '主角', '档案员', '谨慎', '第 1 章前已离开本市')`,
    [bibleId],
  );
  await db.pool.query(
    `INSERT INTO bible_world_rules (bible_id, name, rule) VALUES ($1, '档案馆', '夜间闭馆')`,
    [bibleId],
  );

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    authoringStore: authoring,
    store: chapters,
    llmCheckerGatewayFactory: checkerGateway,
  });
  app = Fastify({ logger: false });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime.drain();
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-AI-03 语义校验', () => {
  it('5 条语义矛盾 ≥4 条检出，每条带双方依据；重复复检不重复入库', async () => {
    const first = (await runtime.runConsistencyCheck(chapterId)) as {
      status: string;
      detected: number;
      created: number;
    };
    expect(first.status).toBe('completed');
    expect(first.detected).toBe(5);
    expect(first.created).toBe(5);

    const list = await chapters.listConsistencyIssues({ workId, detector: 'llm', limit: 50 });
    expect(list).toHaveLength(5);
    for (const issue of list) {
      const evidence = issue.evidence as { left?: string; right?: string };
      expect(evidence.left).toBeTruthy();
      expect(evidence.right).toBeTruthy();
      expect(issue.issueKey).toMatch(/^[0-9a-f]{32}$/u);
    }

    const second = (await runtime.runConsistencyCheck(chapterId)) as { created: number };
    expect(second.created).toBe(0);
    expect(await chapters.listConsistencyIssues({ workId, detector: 'llm', limit: 50 })).toHaveLength(5);
  });

  it('忽略必须 reason（缺失 400）；忽略后同键不再提示；撤销后恢复', async () => {
    const list = await chapters.listConsistencyIssues({ workId, detector: 'llm', limit: 50 });
    const target = list[0] as { id: string; issueKey: string | undefined };

    const noReason = await app.inject({
      method: 'POST',
      url: `/api/v1/consistency-issues/${target.id}/ignore`,
      payload: {},
    });
    expect(noReason.statusCode).toBe(400);

    const ignored = await app.inject({
      method: 'POST',
      url: `/api/v1/consistency-issues/${target.id}/ignore`,
      payload: { reason: '时间线是我故意写的倒叙，不是误报' },
    });
    expect(ignored.statusCode).toBe(200);
    const ignoredData = JSON.parse(ignored.body) as { data: { status: string; ignoreReason: string } };
    expect(ignoredData.data.status).toBe('ignored');
    expect(ignoredData.data.ignoreReason).toContain('倒叙');

    // 清掉其余 4 条，复检：只应重新写入 4 条（被忽略的 1 条不再提示）
    await db.pool.query(
      `DELETE FROM consistency_issues WHERE work_id = $1 AND detector = 'llm' AND status = 'open'`,
      [workId],
    );
    const afterIgnore = (await runtime.runConsistencyCheck(chapterId)) as {
      detected: number;
      created: number;
      skippedIgnored: number;
    };
    expect(afterIgnore.detected).toBe(5);
    expect(afterIgnore.skippedIgnored).toBe(1);
    expect(afterIgnore.created).toBe(4);

    // 撤销忽略 → 状态回 open
    const reopened = await app.inject({
      method: 'POST',
      url: `/api/v1/consistency-issues/${target.id}/reopen`,
    });
    expect(reopened.statusCode).toBe(200);
    expect((JSON.parse(reopened.body) as { data: { status: string } }).data.status).toBe('open');

    // 全部清空后复检 → 5 条重新可提示
    await db.pool.query('DELETE FROM consistency_issues WHERE work_id = $1', [workId]);
    const afterReopen = (await runtime.runConsistencyCheck(chapterId)) as { created: number };
    expect(afterReopen.created).toBe(5);
  });

  it('校准导入：TP→resolved / FP→ignored 并记录判定；非法 verdict 400', async () => {
    const list = await chapters.listConsistencyIssues({ workId, detector: 'llm', limit: 50 });
    const tp = list[0] as { id: string };
    const fp = list[1] as { id: string };

    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/consistency-issues/calibration`,
      payload: { items: [{ issueId: tp.id, verdict: 'maybe' }] },
    });
    expect(bad.statusCode).toBe(400);

    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/consistency-issues/calibration`,
      payload: {
        items: [
          { issueId: tp.id, verdict: 'true_positive', note: '人工确认是矛盾' },
          { issueId: fp.id, verdict: 'false_positive', note: '人工确认是误报' },
        ],
      },
    });
    expect(ok.statusCode).toBe(200);
    expect((JSON.parse(ok.body) as { data: { updated: number } }).data.updated).toBe(2);

    const after = await chapters.listConsistencyIssues({ workId, detector: 'llm', limit: 50 });
    const tpRow = after.find((issue) => issue.id === tp.id);
    const fpRow = after.find((issue) => issue.id === fp.id);
    expect(tpRow?.status).toBe('resolved');
    expect(tpRow?.calibrationVerdict).toBe('true_positive');
    expect(fpRow?.status).toBe('ignored');
    expect(fpRow?.calibrationVerdict).toBe('false_positive');
    expect(fpRow?.ignoreReason).toContain('误报');
  });

  it('未注入校验网关 → skipped not_configured（不阻断）', async () => {
    const bare = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: false, dataDir },
      logger,
      pool: db.pool as never,
      authoringStore: authoring,
      store: chapters,
    });
    const outcome = (await bare.runConsistencyCheck(chapterId)) as { status: string; reason: string };
    expect(outcome.status).toBe('skipped');
    expect(outcome.reason).toBe('not_configured');
    await bare.drain();
  });
});
