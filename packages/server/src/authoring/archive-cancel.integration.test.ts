/**
 * 档案抽取的取消闭环（真库）。
 *
 * 作者点「取消抽取」是为了停花钱（PRD v1.10）。此前取消只改了 `tasks.status`，
 * 执行器从不回头看任务状态：实测取消后仍一路跑到 ch45。这里钉四件事：
 * ① 取消后的下一章不再调用模型，也不给没抽的章写收据；
 * ② 已抽的那章照常落档（钱不能白花）；
 * ③ 运行落账为 `failed` + `E_TASK_CANCELED`——留在 `running` 会让续跑永久 409；
 * ④ 任务状态保持 `cancelled`，不被 `executeTask` 盖章成 failed/completed；并且续跑能接着抽。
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

const logger = createLogger('archive-cancel-it', 'error');
const NAMES: Record<number, string> = { 1: '甲', 2: '乙', 3: '丙' };

let db: TestDb;
let store: ReturnType<typeof createAuthoringStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let dataDir = '';
let workId = '';
let calls = 0;
/** 第一章抽完就取消：用它保证「取消发生在章与章之间」这一时序可测。 */
let cancelAfterChapter = 1;

function chapterNoOf(request: ChatRequest): number {
  const text = request.messages.map((message) => message.content).join('\n');
  if (text.includes('第二章正文')) return 2;
  if (text.includes('第三章正文')) return 3;
  return 1;
}

/** 直接写库取消，模拟作者点按钮后的那一行状态。 */
async function cancelLatestArchiveTask(): Promise<void> {
  await db.pool.query(
    `UPDATE tasks SET status = 'cancelled', updated_at = now()
      WHERE id = (SELECT id FROM tasks WHERE type = 'archive_extract' ORDER BY created_at DESC LIMIT 1)`,
  );
}

function gateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-cancel',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      const chapterNo = chapterNoOf(request);
      calls += 1;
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
        model: 'fake-cancel',
        ttftMs: 1,
        durationMs: 1,
      };
    },
  } as unknown as ChatGateway;
}

/** 包住真网关：第 N 章返回后取消，于是第 N+1 章开头的中止检查必然命中。 */
function gatewayWithCancel(): ChatGateway {
  const inner = gateway();
  return {
    ...inner,
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      const result = await inner.streamChat(request);
      if (chapterNoOf(request) === cancelAfterChapter) await cancelLatestArchiveTask();
      return result;
    },
  } as unknown as ChatGateway;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-archive-cancel-'));
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });
  const work = await store.createWork({ title: '取消抽取' });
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
    gatewayFactory: (kind) => (kind === 'archive' ? gatewayWithCancel() : null),
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('档案抽取取消', () => {
  it('取消后停手、已抽的落档、运行可续跑', async () => {
    const started = await runtime.startArchiveExtraction(workId, { source: 'own' });
    expect(started).toMatchObject({ batchChapters: 3, resumed: false });
    await runtime.drain();

    // ① 只有第一章打了模型；第二、三章没被调用、也没被写成「跳过」收据
    expect(calls, '取消后不能再调用模型').toBe(1);
    const detail = await runtime.getExtractionRun(started.runId);
    const run = detail.run as unknown as {
      id: string;
      status: string;
      errorCode: string | null;
      doneChapters: number;
    };
    const steps = await db.pool.query<{ chapter_no: number; status: string }>(
      'SELECT chapter_no, status FROM archive_extraction_steps WHERE run_id = $1 ORDER BY chapter_no',
      [run.id],
    );
    expect(
      steps.rows.map((row) => [row.chapter_no, row.status]),
      '中止章不写收据：它仍是「没抽过」，续跑才会重抽',
    ).toEqual([[1, 'done']]);

    // ② 已付的钱要落档
    const archive = await store.getLatestArchive(workId, null);
    expect(archive?.characters.map((item) => item.name)).toEqual(['甲']);

    // ③ 运行落账 failed + 取消码（不是 completed，也不能留在 running）
    expect(run.status).toBe('failed');
    expect(run.errorCode).toBe('E_TASK_CANCELED');
    expect(run.doneChapters).toBe(1);

    // ④ 任务保持 cancelled，没被盖章成 failed/completed
    const taskRow = await db.pool.query<{ status: string }>(
      'SELECT status FROM tasks WHERE id = $1',
      [started.taskId],
    );
    expect(taskRow.rows[0]?.status).toBe('cancelled');

    // ⑤ 续跑不被 409 挡住，并把剩下的两章补完
    cancelAfterChapter = 99;
    const resumed = await runtime.startArchiveExtraction(workId, { resumeRunId: run.id });
    expect(resumed).toMatchObject({ resumed: true, batchChapters: 2 });
    await runtime.drain();

    const afterResume = await runtime.getExtractionRun(run.id);
    const run2 = afterResume.run as unknown as { status: string; doneChapters: number };
    expect(run2.doneChapters).toBe(3);
    expect(run2.status).toBe('completed');
    const archive2 = await store.getLatestArchive(workId, null);
    expect(archive2?.characters.map((item) => item.name).sort()).toEqual(['丙', '乙', '甲'].sort());
    expect(calls).toBe(3);
  });
});
