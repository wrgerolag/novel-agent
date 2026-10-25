/**
 * 档案抽取断点续跑（真库）。
 *
 * ① 失败章不算「跳过」，剩余 = 总数 − 已完成 − 空章；
 * ② 续跑只重试剩余章，已完成的章不再调用模型；
 * ③ 续跑产出的新档案版本必须与本次 run 上一版合并——否则前几批的人物/世界观会被冲掉；
 * ④ 全部完成后再次续跑 409。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGateway, ChatRequest, ChatResult } from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore, type PgPool } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime } from './runtime';

const logger = createLogger('archive-resume-it', 'error');
const NAMES: Record<number, string> = { 1: '甲', 2: '乙', 3: '丙' };

let db: TestDb;
let store: ReturnType<typeof createAuthoringStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let dataDir = '';
let workId = '';
let calls = 0;
/** 第二章前两次调用失败（首次 + 重试），续跑时放行。 */
let chapter2Failures = 2;

function chapterNoOf(request: ChatRequest): number {
  const text = request.messages.map((message) => message.content).join('\n');
  if (text.includes('第二章正文')) return 2;
  if (text.includes('第三章正文')) return 3;
  return 1;
}

function gateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-resume',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      calls += 1;
      const chapterNo = chapterNoOf(request);
      if (chapterNo === 2 && chapter2Failures > 0) {
        chapter2Failures -= 1;
        throw Object.assign(new Error('模拟模型超时'), { code: 'E_MODEL_TIMEOUT' });
      }
      return {
        text: JSON.stringify({
          plotSummary: `第${String(chapterNo)}章梗概`,
          characters: [
            {
              name: NAMES[chapterNo],
              role: '角色',
              identity: null,
              traits: null,
              speech: null,
              firstChapterNo: chapterNo,
              confidence: 0.8,
            },
          ],
          relations: [],
          world: [],
          style: null,
        }),
        usage: { tokensIn: 10, tokensOut: 5 },
        finishReason: 'stop',
        model: 'fake-resume',
        ttftMs: 1,
        durationMs: 1,
      };
    },
  } as unknown as ChatGateway;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-archive-resume-'));
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });
  const work = await store.createWork({ title: '断点续跑' });
  workId = work.work.id;

  const chapters = createChapterStore(db.pool as PgPool);
  for (const [chapterNo, title, body] of [
    [1, '第一章', '第一章正文'],
    [2, '第二章', '第二章正文'],
    [3, '第三章', '第三章正文'],
  ] as const) {
    const chapter = await chapters.createChapter({ workId, chapterNo, title });
    await chapters.saveVersion({ chapterId: chapter.id, body, origin: 'human' });
  }

  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: (kind) => (kind === 'archive' ? gateway() : null),
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('档案抽取断点续跑', () => {
  it('失败章计入剩余；续跑只重试剩余章，并与上一批档案合并', async () => {
    const first = await runtime.startArchiveExtraction(workId, { source: 'own' });
    expect(first).toMatchObject({ totalChapters: 3, batchChapters: 3, resumed: false });
    await runtime.drain();

    const afterFirst = await runtime.getLatestArchiveExtraction(workId);
    expect(afterFirst.source).toBe('own');
    expect(afterFirst.remainingChapters).toBe(1);
    const run1 = afterFirst.run as unknown as {
      id: string;
      source: string | null;
      doneChapters: number;
      skippedChapters: number;
      status: string;
    };
    expect(run1.source, '来源写在 run 上，删书后也不会被误判').toBe('own');
    expect(run1.status).toBe('completed');
    expect(run1.doneChapters).toBe(2);
    expect(run1.skippedChapters, '失败章不能算跳过，否则永远不会重试').toBe(0);

    const v1 = await store.getLatestArchive(workId, null);
    expect(v1?.characters.map((item) => item.name).sort()).toEqual(['丙', '甲'].sort());

    const resumed = await runtime.startArchiveExtraction(workId, { resumeRunId: run1.id });
    expect(resumed).toMatchObject({ resumed: true, batchChapters: 1, totalChapters: 3 });
    await runtime.drain();

    const afterResume = await runtime.getLatestArchiveExtraction(workId);
    expect(afterResume.remainingChapters).toBe(0);
    const run2 = afterResume.run as unknown as { doneChapters: number; skippedChapters: number };
    expect(run2.doneChapters).toBe(3);
    expect(run2.skippedChapters).toBe(0);

    const v2 = await store.getLatestArchive(workId, null);
    expect(v2?.version).toBe(2);
    expect(
      v2?.characters.map((item) => item.name).sort(),
      '续跑版本必须带上上一批的甲/丙，而不是只剩乙',
    ).toEqual(['丙', '乙', '甲'].sort());
    expect(v2?.plotSummary ?? '').toContain('第1章梗概');
    expect(v2?.plotSummary ?? '').toContain('第2章梗概');

    // 第一章/第三章不重跑：ch1 + ch2(失败两次) + ch3 + ch2(续跑) = 5
    expect(calls).toBe(5);

    await expect(
      runtime.startArchiveExtraction(workId, { resumeRunId: run1.id }),
    ).rejects.toMatchObject({ httpStatus: 409 });
  });
});
