/**
 * S1-AI-08 真库集成（PG 5433 + withTestDb；Redis 用故障命令强制内存降级）。
 *
 * 覆盖：
 * - 10 章连写中途暂停（章边界）→ 恢复后继续，不重复版本；
 * - 单章 3 连败暂停 + 四要素 + 前序章保留 → 恢复后同章重试成功；
 * - 崩溃遗留的活跃 generation/generating 章节经 reconcileOnBoot 复位后，
 *   同一章可再次生成（ADR-07 C3 / 不变式 I5）。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkInvariants,
  createPoolExecutor,
  createRedisQueue,
  createRepositories,
  reconcileOnBoot,
  type Executor,
  type QueueCommands,
  type RepositorySet,
  type QueueStore,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { createTaskRunner } from './runner';
import { createTaskRunnerStore } from './store';

const WORKER = '908';
let db: TestDb;
let repos: RepositorySet;
let executor: Executor;
let queue: QueueStore;

function degradedCommands(): QueueCommands {
  const fail = (): Promise<never> => Promise.reject(new Error('redis down（测试强制降级）'));
  return {
    lpush: fail,
    brpop: fail,
    llen: fail,
    set: fail,
    pexpire: fail,
    get: fail,
    del: fail,
    publish: fail,
    flushdb: fail,
    keys: fail,
  };
}

async function seedWork(units: readonly string[]): Promise<{
  workId: string;
  taskId: string;
  chapterByUnit: Map<string, string>;
}> {
  const work = await repos.works.create({ title: `AI-08 ${Date.now().toString(36)}` });
  const task = await repos.tasks.create({
    workId: work.id,
    type: 'chapter_batch',
    totalUnits: units.length,
    payload: { units },
  });
  const chapterByUnit = new Map<string, string>();
  let chapterNo = 1;
  for (const unitKey of units) {
    const chapter = await repos.chapters.create({
      workId: work.id,
      chapterNo,
      title: `第${String(chapterNo)}章`,
    });
    chapterByUnit.set(unitKey, chapter.id);
    await repos.tasks.addStep({ taskId: task.id, unitKey });
    chapterNo += 1;
  }
  return { workId: work.id, taskId: task.id, chapterByUnit };
}

function unitCommitter(
  workId: string,
  taskId: string,
  chapterByUnit: Map<string, string>,
): (unitKey: string) => Promise<void> {
  return async (unitKey: string) => {
    const chapterId = chapterByUnit.get(unitKey);
    if (chapterId === undefined) throw new Error(`未知单元 ${unitKey}`);
    const chapter = await repos.chapters.getById(chapterId);
    if (chapter === null) throw new Error(`章节不存在 ${chapterId}`);
    const generation = await repos.generations.create({
      workId,
      chapterId,
      kind: 'chapter',
      role: 'writer',
      taskId,
    });
    try {
      await repos.uow.run((tx) =>
        repos.chapters.commitChapter(tx, {
          workId,
          chapterId,
          expectedChapterRowVersion: chapter.rowVersion,
          body: `第${String(chapter.chapterNo)}章正文。${'雨落在瓦上。'.repeat(8)}`,
          origin: 'ai',
          generationId: generation.id,
          taskId,
          unitKey,
          usage: { tokensIn: 10, tokensOut: 20, costMicro: 0n },
        }),
      );
      await repos.generations.finish(generation.id, 'completed');
    } catch (error) {
      await repos.generations.finish(generation.id, 'failed').catch(() => undefined);
      throw error;
    }
  };
}

async function scalar(sql: string, params: readonly unknown[] = []): Promise<number> {
  const result = await executor.query<{ n: number }>(sql, params);
  return result.rows[0]?.n ?? -1;
}

beforeAll(async () => {
  db = await withTestDb({ workerId: WORKER });
  repos = createRepositories(db.pool, { dataDir: join(tmpdir(), 'novel-ai08') });
  executor = createPoolExecutor(db.pool);
  queue = createRedisQueue({
    url: 'redis://127.0.0.1:6380/15',
    client: degradedCommands(),
    commandTimeoutMs: 50,
    failureCooldownMs: 60_000,
  });
}, 30_000);

afterAll(async () => {
  await queue?.close();
  await db?.close();
});

describe('AI-08 长任务引擎（真库）', () => {
  it('10 章连写中途暂停/恢复，无重复版本、无重复计费', async () => {
    const units = Array.from({ length: 10 }, (_, index) => `ch-${String(index + 1)}`);
    const { workId, taskId, chapterByUnit } = await seedWork(units);
    const commit = unitCommitter(workId, taskId, chapterByUnit);

    let releaseThird!: () => void;
    let thirdReached!: () => void;
    const third = new Promise<void>((resolve) => { thirdReached = resolve; });
    const thirdGate = new Promise<void>((resolve) => { releaseThird = resolve; });
    let commits = 0;

    const runner = createTaskRunner({
      store: createTaskRunnerStore(repos),
      queue,
      heartbeatIntervalMs: 60_000,
      retryLimit: 3,
      retryBackoffMs: 0,
      pollTimeoutSec: 0,
      runUnit: async ({ step }) => {
        await commit(step.unitKey);
        commits += 1;
        if (commits === 3) {
          thirdReached();
          await thirdGate; // 等测试发出暂停请求后，再结束第三章（章边界）
        }
      },
    });

    const running = runner.runOnce();
    await third;
    await runner.pauseTask(taskId);
    releaseThird();
    const paused = await running;

    expect(paused.status).toBe('paused');
    const afterPause = await repos.tasks.getById(taskId);
    expect(afterPause?.status).toBe('paused');
    expect(afterPause?.doneUnits).toBe(3);
    expect(afterPause?.pauseRequested).toBe(false);

    await runner.resumeTask(taskId);
    const completed = await runner.runOnce();
    expect(completed).toMatchObject({ status: 'completed', doneUnits: 10 });

    const chapterIds = [...chapterByUnit.values()];
    expect(await scalar("SELECT count(*)::int AS n FROM task_steps WHERE task_id=$1 AND status='done'", [taskId])).toBe(10);
    expect(await scalar('SELECT count(*)::int AS n FROM chapter_versions WHERE chapter_id = ANY($1::uuid[])', [chapterIds])).toBe(10);
    expect(
      await scalar(
        `SELECT count(*)::int AS n FROM (
           SELECT chapter_id, version_no FROM chapter_versions
            WHERE chapter_id = ANY($1::uuid[])
            GROUP BY chapter_id, version_no HAVING count(*) > 1) d`,
        [chapterIds],
      ),
    ).toBe(0);
    expect(await scalar('SELECT count(*)::int AS n FROM usage_ledger WHERE task_id=$1', [taskId])).toBe(10);
  }, 30_000);

  it('单章 3 连败暂停（四要素）→ 恢复后同章重试成功，前序章保留', async () => {
    const { workId, taskId, chapterByUnit } = await seedWork(['ch-1', 'ch-2']);
    const commit = unitCommitter(workId, taskId, chapterByUnit);
    let failSecond = true;

    const runner = createTaskRunner({
      store: createTaskRunnerStore(repos),
      queue,
      heartbeatIntervalMs: 60_000,
      retryLimit: 3,
      retryBackoffMs: 0,
      pollTimeoutSec: 0,
      runUnit: async ({ step }) => {
        if (step.unitKey === 'ch-2' && failSecond) throw new Error('上游 500：模型不可用');
        await commit(step.unitKey);
      },
    });

    const paused = await runner.runOnce();
    expect(paused).toMatchObject({ status: 'paused', doneUnits: 1 });
    const task = await repos.tasks.getById(taskId);
    expect(task?.status).toBe('paused');
    expect(task?.errorMessageJson).toMatchObject({
      inputSummary: expect.any(String),
      actionsTaken: expect.any(String),
      failureReason: expect.any(String),
      resumeFrom: 'ch-2',
    });
    const failedStep = await repos.tasks.getStep(taskId, 'ch-2');
    expect(failedStep?.attempt).toBe(3);
    expect(failedStep?.status).toBe('failed');
    expect(
      await scalar('SELECT count(*)::int AS n FROM chapter_versions WHERE chapter_id=$1', [chapterByUnit.get('ch-1')]),
    ).toBe(1);

    failSecond = false;
    await runner.resumeTask(taskId);
    const resumed = await runner.runOnce();
    expect(resumed).toMatchObject({ status: 'completed', doneUnits: 2 });
    expect(
      await scalar('SELECT count(*)::int AS n FROM chapter_versions WHERE chapter_id=$1', [chapterByUnit.get('ch-2')]),
    ).toBe(1);
  }, 30_000);

  it('崩溃遗留活跃生成 → reconcileOnBoot 复位 → 同章可再次生成（I5）', async () => {
    const { workId, taskId, chapterByUnit } = await seedWork(['ch-1']);
    const chapterId = chapterByUnit.get('ch-1');
    if (chapterId === undefined) throw new Error('缺少 ch-1');
    await repos.tasks.start(taskId);
    await repos.tasks.startStep(taskId, 'ch-1');
    const before = await repos.chapters.getById(chapterId);
    if (before === null) throw new Error('章节不存在');
    await repos.chapters.updateStatus(chapterId, before.rowVersion, 'generating');
    const active = await repos.generations.create({
      workId,
      chapterId,
      kind: 'chapter',
      role: 'writer',
      taskId,
    });
    await executor.query("UPDATE generations SET status='running' WHERE id=$1", [active.id]);

    const report = await reconcileOnBoot(executor, queue);
    expect(report.invariants.pass).toBe(true);
    expect((await repos.tasks.getById(taskId))?.status).toBe('paused');
    expect((await repos.generations.getById(active.id))?.status).toBe('aborted');
    expect((await repos.chapters.getById(chapterId))?.status).toBe('draft');
    expect((await checkInvariants(executor, queue)).pass).toBe(true);

    const commit = unitCommitter(workId, taskId, chapterByUnit);
    const runner = createTaskRunner({
      store: createTaskRunnerStore(repos),
      queue,
      heartbeatIntervalMs: 60_000,
      retryLimit: 3,
      retryBackoffMs: 0,
      pollTimeoutSec: 0,
      runUnit: async ({ step }) => commit(step.unitKey),
    });
    await runner.resumeTask(taskId);
    const result = await runner.runOnce();
    expect(result).toMatchObject({ status: 'completed', doneUnits: 1 });
    expect(
      await scalar('SELECT count(*)::int AS n FROM chapter_versions WHERE chapter_id=$1', [chapterId]),
    ).toBe(1);
    expect(
      await scalar(
        "SELECT count(*)::int AS n FROM generations WHERE chapter_id=$1 AND status IN ('queued','running','paused')",
        [chapterId],
      ),
    ).toBe(0);
  }, 30_000);
});
