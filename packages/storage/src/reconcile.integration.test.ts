/**
 * 对账与不变式集成测试（S1-DATA-03 验收②③⑥⑦）——真 PG + Redis 命令层替身。
 *
 * 覆盖 POC-06 的五个场景（每个场景都以「不变式 I1–I5 全过 + 章节/版本/账本零丢失零重复」收尾）：
 * ①入队后 FLUSHDB ②运行中杀 Redis ③杀进程重启 ④人为制造 running/租约不一致 ⑤两 runner 抢同一任务
 *
 * 为什么用命令层替身而不是真 6380：本测试要精确控制「键空间什么时候丢、命令第几条开始抛错」，
 * 真实例要靠 kill/FLUSHDB 时序，反而不可重复；真实例验证留给 `ops/poc06`（同一套断言口径）。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PgPool } from './drivers/pg/pool';
import { withTestDb } from './testing/index';
import { createFakeRedisCommands, type FakeRedisCommands } from './probes/fakes';
import {
  checkInvariants,
  diffProgress,
  snapshotProgress,
} from './reconcile/invariants';
import { reconcileOnBoot, reconcileTick } from './reconcile/reconcile';
import { createRedisQueue, type QueueStore } from './redis/queue';
import { createRepositories } from './repositories';
import type { Executor, RepositorySet } from './repository/ports';

const DATA_DIR = join(tmpdir(), 'novel-reconcile-test');

let pool: PgPool;
let repos: RepositorySet;
let executor: Executor;
let redis: FakeRedisCommands;
let queue: QueueStore;
let dbUp = false;
let testDb: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  testDb = await withTestDb();
  pool = testDb.pool;
  dbUp = true;
  repos = createRepositories(pool, { dataDir: DATA_DIR });
  executor = {
    async query<R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const result = await pool.query(sql, params === undefined ? undefined : [...params]);
      return { rows: result.rows as R[], rowCount: result.rowCount };
    },
  };
  redis = createFakeRedisCommands();
  queue = createRedisQueue({
    url: 'redis://fake:6380/0',
    client: redis,
    failureCooldownMs: 1,
    runnerId: 'runner-A',
  });
});

afterAll(async () => {
  await queue?.close().catch(() => undefined);
  await testDb?.close();
});

/** 建「作品 + 章节 + 任务（+ 检查点）」。 */
async function seed(input: {
  taskStatus?: string;
  chapterStatus?: string;
  heartbeatAgoMs?: number | null;
} = {}): Promise<{ workId: string; chapterId: string; taskId: string }> {
  const work = await repos.works.create({ title: `对账用例-${String(Date.now())}-${String(Math.random()).slice(2, 6)}` });
  const chapter = await repos.chapters.create({
    workId: work.id,
    chapterNo: 1,
    status: input.chapterStatus ?? 'planned',
  });
  const task = await repos.tasks.create({
    workId: work.id,
    type: 'chapter_batch',
    totalUnits: 3,
    status: input.taskStatus ?? 'queued',
  });
  await repos.tasks.addStep({ taskId: task.id, unitKey: '1', status: 'pending' });
  if (input.heartbeatAgoMs !== null && input.heartbeatAgoMs !== undefined) {
    await pool.query(
      "UPDATE tasks SET heartbeat_at = now() - ($2::int * interval '1 millisecond') WHERE id = $1",
      [task.id, input.heartbeatAgoMs],
    );
  }
  return { workId: work.id, chapterId: chapter.id, taskId: task.id };
}

/** 数据快照（「零丢失零重复」判据）。 */
async function dataSnapshot(): Promise<{
  chapters: number;
  versions: number;
  ledger: number;
  duplicateVersions: number;
}> {
  const one = async (sql: string): Promise<number> => {
    const r = await pool.query<{ n: number }>(sql);
    return r.rows[0]?.n ?? -1;
  };
  return {
    chapters: await one('SELECT count(*)::int AS n FROM chapters'),
    versions: await one('SELECT count(*)::int AS n FROM chapter_versions'),
    ledger: await one('SELECT count(*)::int AS n FROM usage_ledger'),
    duplicateVersions: await one(
      `SELECT count(*)::int AS n FROM (
         SELECT chapter_id, version_no FROM chapter_versions
          GROUP BY chapter_id, version_no HAVING count(*) > 1) d`,
    ),
  };
}

async function expectInvariantsPass(): Promise<void> {
  const report = await checkInvariants(executor, queue);
  const failed = report.checks.filter((c) => !c.pass);
  expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
  expect(report.pass).toBe(true);
}

describe('S1-DATA-03 对账与不变式', () => {
  it('PG 可达（不可达则后续用例无意义）', () => {
    expect(dbUp).toBe(true);
  });

  it('② POST/GET 契约形状：reconcile 返回 {repaired, drifted, details} + invariants', async () => {
    const report = await reconcileTick(executor, queue);
    expect(report).toMatchObject({ mode: 'tick', scope: 'queue' });
    expect(typeof report.repaired).toBe('number');
    expect(typeof report.drifted).toBe('number');
    expect(Array.isArray(report.details)).toBe(true);
    expect(report.invariants.checks.map((c) => c.id)).toEqual(['I1', 'I2', 'I3', 'I4', 'I5']);
    expect(['redis', 'memory']).toContain(report.queueBackend);
  });

  it('POC-06 ① 入队后 FLUSHDB → tick 从 PG 重建唤醒队列（条数 == queued）', async () => {
    await seed({ taskStatus: 'queued' });
    await seed({ taskStatus: 'queued' });
    const queued = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM tasks WHERE status = 'queued'",
    );
    const queuedCount = queued.rows[0]?.n ?? 0;
    expect(queuedCount).toBeGreaterThanOrEqual(2);

    // 先正常入队（模拟入队成功），然后 Redis 数据全丢
    const ids = await pool.query<{ id: string }>("SELECT id FROM tasks WHERE status = 'queued'");
    await queue.rebuildWake(ids.rows.map((r) => r.id));
    expect((await queue.wakeLength()).length).toBe(queuedCount);

    redis.flush(); // FLUSHDB
    expect((await queue.wakeLength()).length).toBe(0);
    const beforeReconcile = await dataSnapshot();

    const report = await reconcileTick(executor, queue);
    // EX-24：Redis 丢的只是队列，业务数据零丢失（章节/版本/计费与对账前一致）
    expect(await dataSnapshot()).toEqual(beforeReconcile);
    const stepC = report.details.find((d) => d.step === 'c/rebuild_wake');
    expect(stepC?.repaired).toBe(queuedCount);
    expect((await queue.wakeLength()).length).toBe(queuedCount);
    expect(report.invariants.pass).toBe(true);
  });

  it('POC-06 ② 运行中杀 Redis → 原语全降级、PG 零变化、恢复后承租约', async () => {
    const s = await seed({ taskStatus: 'running', heartbeatAgoMs: 0 });
    await repos.uow.run((tx) =>
      repos.chapters.commitChapter(tx, {
        workId: s.workId,
        chapterId: s.chapterId,
        expectedChapterRowVersion: 0,
        body: '已完成的第 1 章正文。',
        origin: 'ai',
        taskId: s.taskId,
        unitKey: '1',
        usage: { tokensIn: 10, tokensOut: 20, costMicro: 5n, role: 'writer' },
      }),
    );
    const before = await dataSnapshot();
    expect(before.duplicateVersions).toBe(0);

    const lease = await queue.acquireLease(s.taskId);
    expect(lease.acquired).toBe(true);

    redis.breakIt(); // 运行中杀 Redis
    // 三原语都不得抛错
    await expect(queue.wake(s.taskId)).resolves.toMatchObject({ ok: true, degraded: true });
    const degradedLease = await queue.acquireLease('11111111-1111-4111-8111-111111111111');
    expect(degradedLease).toMatchObject({ ok: true, degraded: true });
    await expect(queue.broadcast(s.taskId, { type: 'task_progress' })).resolves.toMatchObject({
      ok: true,
      degraded: true,
    });

    // PG 侧零变化（Redis 丢的是「谁在动」，不是业务数据）
    const during = await dataSnapshot();
    expect(during).toEqual(before);
    expect(await checkInvariants(executor, queue).then((r) => r.pass)).toBe(true);

    // 恢复：tick 应重新拿到租约（a 项）
    redis.heal();
    await new Promise((r) => setTimeout(r, 5));
    const report = await reconcileTick(executor, queue);
    expect(report.details.find((d) => d.step === 'a/lease_reacquire')).toBeDefined();
    expect(report.invariants.pass).toBe(true);
  });

  it('POC-06 ③ 杀进程后重启 → reconcileOnBoot 复位任务/生成/章节，且版本不重复', async () => {
    const s = await seed({ taskStatus: 'running', chapterStatus: 'generating', heartbeatAgoMs: 5_000 });
    // 活跃生成（无合法版本落盘 → 崩溃时的真实状态）
    await repos.generations.create({
      workId: s.workId,
      chapterId: s.chapterId,
      kind: 'chapter',
      taskId: s.taskId,
    });
    const before = await dataSnapshot();

    // 档案抽取运行停在 running：崩溃后没人收尾，续跑会被「该抽取正在进行中」409 永久挡住（2026-11-02 实测）
    const runRow = (
      await pool.query<{ id: string }>(
        `INSERT INTO archive_extraction_runs (work_id, task_id, source, status, total_chapters)
         VALUES ($1, $2, 'reference', 'running', 3)
         RETURNING id`,
        [s.workId, s.taskId],
      )
    ).rows[0];
    if (runRow === undefined) throw new Error('抽取运行插入失败');
    await pool.query(
      `INSERT INTO archive_extraction_steps (run_id, ref_id, chapter_no, status, duration_ms, error_code)
       VALUES ($1, NULL, 1, 'done', 1000, NULL),
              ($1, NULL, 2, 'skipped', 0, 'E_ARCHIVE_EMPTY'),
              ($1, NULL, 3, 'skipped', 5000, 'E_STREAM_TRUNCATED')`,
      [runRow.id],
    );

    const report = await reconcileOnBoot(executor, queue);
    const step0 = report.details.find((d) => d.step === '0/orphan_generation');
    expect(step0?.repaired).toBeGreaterThanOrEqual(1); // 生成 + 章节两个都要复位
    const step1 = report.details.find((d) => d.step === '1/reset_running');
    expect(step1?.repaired).toBeGreaterThanOrEqual(1);

    // 1b：运行行按收据落账，续跑的门就此打开（`done` 1 条、空正文跳过 1 条，超时那条留在剩余里）
    const step1b = report.details.find((d) => d.step === '1b/reset_extraction_runs');
    expect(step1b?.repaired).toBeGreaterThanOrEqual(1);
    const finalized = await pool.query<{
      status: string;
      error_code: string | null;
      done_chapters: number;
      skipped_chapters: number;
      fin: boolean;
    }>(
      `SELECT status, error_code, done_chapters, skipped_chapters, finished_at IS NOT NULL AS fin
         FROM archive_extraction_runs WHERE id = $1`,
      [runRow.id],
    );
    expect(finalized.rows[0]).toMatchObject({
      status: 'failed',
      error_code: 'E_QUEUE_LOST',
      done_chapters: 1,
      skipped_chapters: 1,
      fin: true,
    });

    const task = await repos.tasks.getById(s.taskId);
    expect(task?.status).toBe('paused');
    const chapter = await repos.chapters.getById(s.chapterId);
    expect(chapter?.status).toBe('draft');
    const gen = await pool.query<{ status: string; abort_reason: string | null }>(
      'SELECT status, abort_reason FROM generations WHERE chapter_id = $1',
      [s.chapterId],
    );
    expect(gen.rows[0]?.status).toBe('aborted');
    expect(gen.rows[0]?.abort_reason).toBe('orphan_boot');

    const after = await dataSnapshot();
    expect(after.versions).toBe(before.versions); // 没凭空造版本
    expect(after.duplicateVersions).toBe(0);
    await expectInvariantsPass();
    expect(report.invariants.pass).toBe(true);
  });

  it('POC-06 ④ 人为制造 running 与租约不一致 → tick 的 a/b/c/d 各自修好', async () => {
    // a) running 但无租约 → 重新获取
    const a = await seed({ taskStatus: 'running', heartbeatAgoMs: 0 });
    await queue.releaseLease(a.taskId);
    const tickA = await reconcileTick(executor, queue);
    expect(tickA.details.find((d) => d.step === 'a/lease_reacquire')?.repaired).toBeGreaterThanOrEqual(1);
    expect((await queue.hasLease(a.taskId)).present).toBe(true);

    // b) running 且 heartbeat 超时 → paused + 释放租约
    const b = await seed({ taskStatus: 'running', heartbeatAgoMs: 120_000 });
    await queue.acquireLease(b.taskId);
    const tickB = await reconcileTick(executor, queue);
    expect(tickB.details.find((d) => d.step === 'b/heartbeat_timeout')?.repaired).toBeGreaterThanOrEqual(1);
    expect((await repos.tasks.getById(b.taskId))?.status).toBe('paused');
    expect((await queue.hasLease(b.taskId)).present).toBe(false);
    expect(redis.publishedFrames().length).toBeGreaterThanOrEqual(1); // 状态变更已广播

    // d) paused 但租约还在 → 释放
    await queue.acquireLease(b.taskId);
    const tickD = await reconcileTick(executor, queue);
    expect(tickD.details.find((d) => d.step === 'd/release_stale_lease')?.repaired).toBeGreaterThanOrEqual(1);
    expect((await queue.hasLease(b.taskId)).present).toBe(false);

    await expectInvariantsPass();
  });

  it('POC-06 ⑤ 两个 runner 抢同一任务 → 只有一个拿到租约（SET NX 互斥）', async () => {
    const s = await seed({ taskStatus: 'queued' });
    const runnerB = createRedisQueue({
      url: 'redis://fake:6380/0',
      client: redis,
      failureCooldownMs: 1,
      runnerId: 'runner-B',
    });

    const [first, second] = await Promise.all([
      queue.acquireLease(s.taskId),
      runnerB.acquireLease(s.taskId),
    ]);
    const winners = [first, second].filter((r) => r.acquired);
    expect(winners).toHaveLength(1);
    // 两边都必须看到同一个持有者（值里能回答「谁在跑」）
    const holder = first.acquired ? 'runner-A' : 'runner-B';
    expect(first.owner).toBe(holder);
    expect(second.owner).toBe(holder);

    await queue.releaseLease(s.taskId); // 任务是 queued（非 running），租约不可留在终态上（I1）
    await expectInvariantsPass();
  });

  it('⑦ 不变式 I1–I5 逐条可复现：人为破坏后能判定为 FAIL，对账后回到 PASS', async () => {
    const s = await seed({ taskStatus: 'running', heartbeatAgoMs: 0 });
    // 破坏 I5：造一个 task 不在 running 的活跃生成
    await pool.query(
      `INSERT INTO generations (work_id, chapter_id, kind, status)
       VALUES ($1, $2, 'chapter', 'running')`,
      [s.workId, s.chapterId],
    );
    // 把 task 置为 paused，使上面的 generation 成为孤儿
    await pool.query("UPDATE tasks SET status = 'paused' WHERE id = $1", [s.taskId]);

    const broken = await checkInvariants(executor, queue);
    const i5 = broken.checks.find((c) => c.id === 'I5');
    expect(i5?.pass).toBe(false);

    await reconcileOnBoot(executor, queue);
    const healed = await checkInvariants(executor, queue);
    expect(healed.checks.find((c) => c.id === 'I5')?.pass).toBe(true);
    await expectInvariantsPass();
  });

  it('I4 进度单调：快照比对能抓到 done_units 回退', async () => {
    const s = await seed({ taskStatus: 'running', heartbeatAgoMs: 0 });
    await pool.query('UPDATE tasks SET done_units = 2 WHERE id = $1', [s.taskId]);
    const before = await snapshotProgress(executor);
    await pool.query('UPDATE tasks SET done_units = 1 WHERE id = $1', [s.taskId]);
    const after = await snapshotProgress(executor);

    const violations = diffProgress(before, after);
    expect(violations.some((v) => v.kind === 'done_units' && v.target === s.taskId)).toBe(true);
  });
});
