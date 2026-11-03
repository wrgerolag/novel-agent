/**
 * 档案抽取的上游熔断（真库）。
 *
 * 现象（2026-11-03 实测）：本机主笔进程被回收后，续跑的 196 个单元里 194 个用 3 毫秒
 * 失败一次，全被写成 `skipped/E_UPSTREAM`，任务以 `completed` 收尾——作者看到「跑完了」，
 * 实际只抽了 1 章。这里钉四件事：
 * ① 连续 3 章撞上上游不可用就停手，剩下的章**不写收据**（否则会被当成「处理过」）；
 * ② 停手前的章记 `failed` 而不是 `skipped`：失败要能被续跑重抽，跳过才是不该重抽的；
 * ③ 运行落 `failed` + 真实上游错误码，任务落 `paused` + 同一错误码与人话原因（引擎对单元失败的
 *    统一口径：能续跑，但绝不顶着「看起来正常」的状态）；
 * ④ 服务回来后按 `resumeRunId` 续跑，把全部章节补齐。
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

const logger = createLogger('archive-outage-it', 'error');
const NAMES: Record<number, string> = { 1: '甲', 2: '乙', 3: '丙', 4: '丁', 5: '戊' };
const CHAPTER_TOTAL = 5;

let db: TestDb;
let store: ReturnType<typeof createAuthoringStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let dataDir = '';
let workId = '';
let calls = 0;
/** 上游是否倒着：true=每次调用都抛 E_UPSTREAM。 */
let upstreamDown = true;

function chapterNoOf(request: ChatRequest): number {
  const text = request.messages.map((message) => message.content).join('\n');
  for (let no = CHAPTER_TOTAL; no >= 1; no -= 1) {
    if (text.includes(`第${String(no)}章正文`)) return no;
  }
  return 1;
}

function gateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-outage',
    async streamChat(request: ChatRequest): Promise<ChatResult> {
      calls += 1;
      if (upstreamDown) {
        throw Object.assign(new Error('模型服务不可达：ECONNREFUSED 127.0.0.1:8137'), { code: 'E_UPSTREAM' });
      }
      const chapterNo = chapterNoOf(request);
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
        model: 'fake-outage',
        ttftMs: 1,
        durationMs: 1,
      };
    },
  } as unknown as ChatGateway;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-archive-outage-'));
  store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });
  const work = await store.createWork({ title: '上游熔断' });
  workId = work.work.id;

  const chapters = createChapterStore(db.pool as PgPool);
  for (let no = 1; no <= CHAPTER_TOTAL; no += 1) {
    const chapter = await chapters.createChapter({ workId, chapterNo: no, title: `第${String(no)}章` });
    await chapters.saveVersion({ chapterId: chapter.id, body: `第${String(no)}章正文`, origin: 'human' });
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

describe('档案抽取上游熔断', () => {
  it('模型服务连死三章就停手，任务落 failed；服务回来后续跑补完全部章节', async () => {
    upstreamDown = true;
    calls = 0;
    const started = await runtime.startArchiveExtraction(workId, { source: 'own' });
    expect(started).toMatchObject({ batchChapters: CHAPTER_TOTAL, resumed: false });
    await runtime.drain();

    const detail = await runtime.getExtractionRun(started.runId);
    const run = detail.run as unknown as {
      id: string;
      status: string;
      errorCode: string | null;
      doneChapters: number;
      skippedChapters: number;
    };

    // ① 熔断后剩下的两章压根没被调用，也没被写成收据
    const steps = await db.pool.query<{ chapter_no: number; status: string; error_code: string | null }>(
      'SELECT chapter_no, status, error_code FROM archive_extraction_steps WHERE run_id = $1 ORDER BY chapter_no',
      [run.id],
    );
    expect(
      steps.rows.map((row) => [row.chapter_no, row.status]),
      '只该有熔断前那三章的收据',
    ).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'failed'],
    ]);
    expect(steps.rows.every((row) => row.error_code === 'E_UPSTREAM')).toBe(true);
    // ② 默认重试 1 次：三章各两次调用，熔断后不再往下打
    expect(calls, '熔断后不能再调用模型').toBe(6);

    // ③ 运行落 failed；任务按引擎统一口径落 paused + 真实上游错误码（paused 不是「暂停中」，
    //    而是「这一单元失败了、修好原因后可以续跑」——UI 侧 taskOutcome 同一判据）
    expect(run.status).toBe('failed');
    expect(run.errorCode).toBe('E_UPSTREAM');
    expect(run.doneChapters).toBe(0);
    expect(run.skippedChapters).toBe(0);
    const taskRow = await db.pool.query<{
      status: string;
      error_code: string | null;
      error_message_json: { failureReason?: string } | null;
    }>('SELECT status, error_code, error_message_json FROM tasks WHERE id = $1', [started.taskId]);
    expect(taskRow.rows[0]?.status).toBe('paused');
    expect(taskRow.rows[0]?.error_code, '任务不能顶着一个看起来像「正常」的状态').toBe('E_UPSTREAM');
    // 失败原因写在 `error_message_json.failureReason`（引擎 pause 的口径），UI 的失败条读的就是它
    expect(taskRow.rows[0]?.error_message_json?.failureReason ?? '').toContain('已停止本批');

    // ④ 服务回来后续跑：五章补齐，且「跳过」计数仍是 0
    upstreamDown = false;
    calls = 0;
    const resumed = await runtime.startArchiveExtraction(workId, { resumeRunId: run.id });
    expect(resumed.resumed).toBe(true);
    await runtime.drain();

    const afterResume = await runtime.getExtractionRun(run.id);
    const run2 = afterResume.run as unknown as {
      status: string;
      doneChapters: number;
      skippedChapters: number;
      errorCode: string | null;
    };
    expect(run2.status).toBe('completed');
    expect(run2.doneChapters).toBe(CHAPTER_TOTAL);
    expect(run2.skippedChapters).toBe(0);
    expect(calls).toBe(CHAPTER_TOTAL);

    const archive = await store.getLatestArchive(workId, null);
    expect(archive?.characters.map((item) => item.name).sort()).toEqual(['丙', '丁', '乙', '戊', '甲'].sort());
  });
});
