/**
 * AI-08 崩溃注入 harness（S1-AI-08 验收②③）。
 *
 * 两档：
 * - `--mode=app`：生成中 SIGKILL 子进程 ×N；重启后 reconcileOnBoot 复位，恢复并跑完；
 * - `--mode=db`：生成中 PgProbe.stopImmediate()（5433 测试实例）×N；重启 PG 后同口径恢复。
 *
 * 纪律：只连 5433 的 novel_agent_test_ai08 与 6380 Redis index 15；
 * 绝不触碰 5432 `postgresql-x64-16` / 6379 用户实例。
 *
 * 时间刻度：默认把「生成 1 章」压到 1.5s、在 0.3–0.9s 处杀，便于 CI；
 * `--unit-ms` 可调大以贴近真实 3–120s 时点。
 */
'use strict';

import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPoolExecutor,
  createPgPool,
  createRedisQueue,
  createRepositories,
  reconcileOnBoot,
  reconcileTick,
  checkInvariants,
  runMigrations,
  MIGRATIONS_DIR,
  type PgPool,
  type QueueStore,
} from '../packages/storage/src/index';
import { assertSafeTestDatabaseUrl } from '../packages/storage/src/testing/test-env-guard';
import { PgProbe, TEST_CLUSTER_PORT } from '../packages/storage/src/probes/pg-cluster-probe';

const PG_ADMIN_URL = 'postgres://postgres:1234@127.0.0.1:5433/postgres';
const AI08_DB = 'novel_agent_test_ai08';
const AI08_URL = `postgres://postgres:1234@127.0.0.1:5433/${AI08_DB}`;
const REDIS_URL = 'redis://127.0.0.1:6380/15';
const DATA_DIR = join(tmpdir(), 'novel-agent-pg-test');

interface Options {
  readonly mode: 'app' | 'db';
  readonly profile: 'ci' | 'real';
  readonly iterations: number;
  readonly unitMs: number;
  readonly killMinMs: number;
  readonly killMaxMs: number;
  readonly seed: number;
}

function parseOptions(argv: readonly string[]): Options {
  const get = (key: string, fallback: string): string => {
    const hit = argv.find((item) => item.startsWith(`--${key}=`));
    return hit === undefined ? fallback : hit.slice(key.length + 3);
  };
  const mode = get('mode', 'app');
  if (mode !== 'app' && mode !== 'db') throw new Error(`--mode 只支持 app/db（收到 ${mode}）`);
  // profile=ci（默认，压缩时间）/ real（3–120s 均匀抽样，贴近真实时点）
  const profile = get('profile', 'ci');
  if (profile !== 'ci' && profile !== 'real') throw new Error(`--profile 只支持 ci/real（收到 ${profile}）`);
  const defaults =
    profile === 'real'
      ? { unitMs: '150000', killMin: '3000', killMax: '120000' }
      : { unitMs: '1500', killMin: '300', killMax: '900' };
  const iterations = Number.parseInt(get('iterations', '20'), 10);
  const unitMs = Number.parseInt(get('unit-ms', defaults.unitMs), 10);
  const killMinMs = Number.parseInt(get('kill-min', defaults.killMin), 10);
  const killMaxMs = Number.parseInt(get('kill-max', defaults.killMax), 10);
  const seed = Number.parseInt(get('seed', '20261021'), 10);
  if (iterations < 1) throw new Error('--iterations 必须 ≥1');
  if (unitMs < 100) throw new Error('--unit-ms 必须 ≥100');
  if (killMaxMs <= killMinMs) throw new Error('--kill-max 必须 > --kill-min');
  if (killMinMs < 1) throw new Error('--kill-min 必须 ≥1');
  return { mode, iterations, unitMs, killMinMs, killMaxMs, seed, profile };
}

/** mulberry32：固定 seed 的轻量 PRNG（同一 seed 可复现杀点）。 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureDatabase(): Promise<void> {
  assertSafeTestDatabaseUrl(AI08_URL);
  const admin = createPgPool(PG_ADMIN_URL, 1);
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [AI08_DB]);
    if (exists.rows.length === 0) await admin.query(`CREATE DATABASE ${AI08_DB}`);
  } finally {
    await admin.end().catch(() => undefined);
  }
}

async function resetSchema(): Promise<PgPool> {
  const pool = createPgPool(AI08_URL, 4);
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await runMigrations(pool, MIGRATIONS_DIR, 'ai08-crash');
  return pool;
}

function newQueue(): QueueStore {
  return createRedisQueue({
    url: REDIS_URL,
    keyPrefix: 'ai08',
    runnerId: `ai08-harness-${String(process.pid)}`,
    leaseTtlMs: 30_000,
  });
}

interface Seeded {
  readonly workId: string;
  readonly taskId: string;
  readonly chapterIds: readonly string[];
}

async function seedTask(pool: PgPool, iteration: number): Promise<Seeded> {
  const repos = createRepositories(pool, { dataDir: join(tmpdir(), 'ai08-harness') });
  const work = await repos.works.create({ title: `AI08-crash-${String(iteration)}-${Date.now().toString(36)}` });
  const chapterIds: string[] = [];
  const units: { unitKey: string; chapterId: string }[] = [];
  for (let index = 0; index < 3; index += 1) {
    const chapter = await repos.chapters.create({
      workId: work.id,
      chapterNo: index + 1,
      title: `第${String(index + 1)}章`,
    });
    chapterIds.push(chapter.id);
    units.push({ unitKey: `ch-${String(index + 1)}`, chapterId: chapter.id });
  }
  const task = await repos.tasks.create({
    workId: work.id,
    type: 'chapter_batch',
    totalUnits: units.length,
    payload: { units },
  });
  for (const unit of units) await repos.tasks.addStep({ taskId: task.id, unitKey: unit.unitKey });
  return { workId: work.id, taskId: task.id, chapterIds };
}

interface Counts {
  readonly doneUnits: number;
  readonly versions: number;
  readonly doneSteps: number;
  readonly usage: number;
  readonly duplicates: number;
}

async function countsOf(pool: PgPool, seeded: Seeded): Promise<Counts> {
  const ids = [...seeded.chapterIds];
  const done = await pool.query<{ n: number }>('SELECT done_units::int AS n FROM tasks WHERE id = $1', [seeded.taskId]);
  const versions = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM chapter_versions WHERE chapter_id = ANY($1::uuid[])',
    [ids],
  );
  const steps = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM task_steps WHERE task_id = $1 AND status = 'done' AND result_version_id IS NOT NULL",
    [seeded.taskId],
  );
  const usage = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM usage_ledger WHERE task_id = $1', [
    seeded.taskId,
  ]);
  const dup = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (
       SELECT chapter_id, version_no FROM chapter_versions
        WHERE chapter_id = ANY($1::uuid[])
        GROUP BY chapter_id, version_no HAVING count(*) > 1) d`,
    [ids],
  );
  return {
    doneUnits: done.rows[0]?.n ?? -1,
    versions: versions.rows[0]?.n ?? -1,
    doneSteps: steps.rows[0]?.n ?? -1,
    usage: usage.rows[0]?.n ?? -1,
    duplicates: dup.rows[0]?.n ?? -1,
  };
}

function assertCounts(counts: Counts, expectedDone: number | null, label: string): void {
  if (counts.duplicates !== 0) throw new Error(`${label}：出现重复版本 ${String(counts.duplicates)} 行`);
  if (expectedDone !== null && counts.doneUnits !== expectedDone) {
    throw new Error(`${label}：done_units=${String(counts.doneUnits)} ≠ ${String(expectedDone)}`);
  }
  if (counts.versions !== counts.doneUnits) {
    throw new Error(`${label}：版本数 ${String(counts.versions)} ≠ done_units ${String(counts.doneUnits)}`);
  }
  if (counts.doneSteps !== counts.doneUnits) {
    throw new Error(`${label}：done step ${String(counts.doneSteps)} ≠ done_units ${String(counts.doneUnits)}`);
  }
  if (counts.usage !== counts.doneUnits) {
    throw new Error(`${label}：usage ${String(counts.usage)} ≠ done_units ${String(counts.doneUnits)}`);
  }
}

interface ChildRun {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stdout: string[];
  readonly stderr: string[];
}

function startChild(taskId: string, unitMs: number, resume: boolean): ChildRun {
  const child = spawn(process.execPath, ['--import', 'tsx', 'ops/ai08-crash-child.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AI08_DATABASE_URL: AI08_URL,
      AI08_TASK_ID: taskId,
      AI08_UNIT_SLEEP_MS: String(unitMs),
      AI08_RESUME: resume ? '1' : '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as unknown as ChildProcessWithoutNullStreams;
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  return { child, stdout, stderr };
}

async function waitFor(child: ChildRun, prefix: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.stdout.some((line) => line.includes(prefix))) return;
    if (child.child.exitCode !== null) {
      throw new Error(`子进程提前退出（code=${String(child.child.exitCode)}）：${child.stderr.join('')}`);
    }
    await sleep(50);
  }
  throw new Error(`等待子进程 ${prefix} 超时（${String(timeoutMs)}ms）`);
}

async function waitExit(child: ChildRun, timeoutMs: number): Promise<number | null> {
  if (child.child.exitCode !== null) return child.child.exitCode;
  return new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`子进程 ${String(timeoutMs)}ms 未退出`)), timeoutMs);
    child.child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function forceKill(child: ChildRun): Promise<void> {
  if (child.child.exitCode !== null) return;
  child.child.kill('SIGKILL');
  await sleep(300);
  if (child.child.exitCode === null && child.child.pid !== undefined) {
    try {
      execFileSync('taskkill', ['/F', '/PID', String(child.child.pid)], { stdio: 'ignore' });
    } catch {
      // 已经退出
    }
  }
  await waitExit(child, 5_000).catch(() => undefined);
}

function restartCluster(): void {
  const probe = new PgProbe({ dataDir: DATA_DIR, port: TEST_CLUSTER_PORT });
  if (!probe.status()) probe.start();
  probe.waitReady(60_000);
}

interface Runtime {
  readonly pool: PgPool;
  readonly queue: QueueStore;
}

function openRuntime(): Runtime {
  return { pool: createPgPool(AI08_URL, 4), queue: newQueue() };
}

async function closeRuntime(runtime: Runtime): Promise<void> {
  await runtime.queue.close().catch(() => undefined);
  await runtime.pool.end().catch(() => undefined);
}

async function reconcileAndAssert(runtime: Runtime, taskId: string): Promise<string> {
  const executor = createPoolExecutor(runtime.pool);
  await reconcileOnBoot(executor, runtime.queue);
  const tick = await reconcileTick(executor, runtime.queue);
  const invariants = await checkInvariants(executor, runtime.queue);
  if (tick.drifted !== 0) throw new Error(`重启后 reconcileTick drifted=${String(tick.drifted)}（应为 0）`);
  if (!invariants.pass) {
    throw new Error(`不变式失败：${invariants.checks.filter((item) => !item.pass).map((item) => item.id).join(',')}`);
  }
  const task = await runtime.pool.query<{ status: string }>('SELECT status FROM tasks WHERE id = $1', [taskId]);
  return task.rows[0]?.status ?? 'missing';
}

async function resumeAndFinish(seeded: Seeded, opts: Options): Promise<void> {
  const child = startChild(seeded.taskId, opts.unitMs, true);
  await waitFor(child, 'AI08_CHILD_DONE', 60_000);
  const code = await waitExit(child, 10_000);
  if (code !== 0) {
    throw new Error(`恢复子进程退出码 ${String(code)}：${child.stderr.join('')}`);
  }
}

async function runAppIteration(
  seeded: Seeded,
  opts: Options,
  random: () => number,
): Promise<'killed' | 'late'> {
  const child = startChild(seeded.taskId, opts.unitMs, false);
  await waitFor(child, 'AI08_CHILD_READY', 30_000);
  const killMs = opts.killMinMs + Math.floor(random() * (opts.killMaxMs - opts.killMinMs));
  await sleep(killMs);
  await forceKill(child);

  const runtime = openRuntime();
  try {
    const status = await reconcileAndAssert(runtime, seeded.taskId);
    const counts = await countsOf(runtime.pool, seeded);
    if (status === 'completed') {
      assertCounts(counts, 3, '晚杀（已完成）');
      return 'late';
    }
    if (status !== 'paused') throw new Error(`SIGKILL 后任务状态=${status}（应为 paused）`);
    if (counts.doneUnits < 0 || counts.doneUnits > 3) throw new Error(`done_units=${String(counts.doneUnits)} 越界`);
    assertCounts(counts, null, 'SIGKILL 后');
    await resumeAndFinish(seeded, opts);
    const after = await countsOf(runtime.pool, seeded);
    assertCounts(after, 3, '恢复完成');
    const invariants = await checkInvariants(createPoolExecutor(runtime.pool), runtime.queue);
    if (!invariants.pass) throw new Error(`恢复后不变式失败（${String(killMs)}ms 杀点）`);
    return 'killed';
  } finally {
    await closeRuntime(runtime);
  }
}

async function runDbIteration(
  seeded: Seeded,
  opts: Options,
  random: () => number,
): Promise<'killed' | 'late'> {
  const child = startChild(seeded.taskId, opts.unitMs, false);
  await waitFor(child, 'AI08_CHILD_READY', 30_000);
  const killMs = opts.killMinMs + Math.floor(random() * (opts.killMaxMs - opts.killMinMs));
  await sleep(killMs);
  console.log(`[ai08-crash]   db: stop -m immediate @${String(killMs)}ms`);
  const probe = new PgProbe({ dataDir: DATA_DIR, port: TEST_CLUSTER_PORT });
  probe.stopImmediate();
  await sleep(500);
  await forceKill(child);
  console.log('[ai08-crash]   db: restarting 5433');
  restartCluster();
  console.log('[ai08-crash]   db: 5433 ready, reconcile');

  const runtime = openRuntime();
  try {
    const status = await reconcileAndAssert(runtime, seeded.taskId);
    const counts = await countsOf(runtime.pool, seeded);
    if (status === 'completed') {
      assertCounts(counts, 3, '晚杀（已完成）');
      return 'late';
    }
    if (status !== 'paused') throw new Error(`PG 崩溃后任务状态=${status}（应为 paused）`);
    assertCounts(counts, null, 'PG 崩溃后');
    await resumeAndFinish(seeded, opts);
    const after = await countsOf(runtime.pool, seeded);
    assertCounts(after, 3, 'PG 崩溃恢复完成');
    const invariants = await checkInvariants(createPoolExecutor(runtime.pool), runtime.queue);
    if (!invariants.pass) throw new Error(`PG 崩溃恢复后不变式失败（${String(killMs)}ms 杀点）`);
    return 'killed';
  } finally {
    await closeRuntime(runtime);
  }
}

/** 汇总「重复版本 / 重复计费」两列（每个 iteration 结束后扫描）。 */
async function scanDuplicates(seeded: Seeded): Promise<{ duplicateVersions: number; duplicateBilling: number }> {
  const pool = createPgPool(AI08_URL, 2);
  try {
    const dupVersions = await pool.query<{ n: number }>(
      `SELECT COALESCE(SUM(n - 1), 0)::int AS n FROM (
         SELECT count(*)::int AS n FROM chapter_versions
          WHERE chapter_id = ANY($1::uuid[])
          GROUP BY chapter_id, version_no HAVING count(*) > 1) d`,
      [[...seeded.chapterIds]],
    );
    const dupBilling = await pool.query<{ n: number }>(
      `SELECT COALESCE(SUM(n - 1), 0)::int AS n FROM (
         SELECT count(*)::int AS n FROM usage_ledger
          WHERE generation_id IS NOT NULL
          GROUP BY generation_id HAVING count(*) > 1) d`,
    );
    return {
      duplicateVersions: dupVersions.rows[0]?.n ?? 0,
      duplicateBilling: dupBilling.rows[0]?.n ?? 0,
    };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2));
  if (new URL(PG_ADMIN_URL).port !== '5433' || new URL(AI08_URL).port !== '5433') {
    throw new Error('harness 只允许 5433');
  }
  if (new URL(AI08_URL).pathname !== `/${AI08_DB}`) throw new Error('harness 测试库名被篡改');
  assertSafeTestDatabaseUrl(AI08_URL);
  await ensureDatabase();

  const resetPool = await resetSchema();
  await resetPool.end();

  const probeQueue = newQueue();
  const wake = await probeQueue.wakeLength();
  await probeQueue.close();
  if (wake.degraded) throw new Error('6380 Redis 不可用：先跑 pnpm test:env-up');

  console.log(
    `[ai08-crash] mode=${opts.mode} profile=${opts.profile} iterations=${String(opts.iterations)} unitMs=${String(opts.unitMs)} kill=${String(opts.killMinMs)}-${String(opts.killMaxMs)}ms（均匀抽样） seed=${String(opts.seed)}`,
  );

  const random = prng(opts.seed);
  let killed = 0;
  let late = 0;
  let failed = 0;
  let duplicateVersions = 0;
  let duplicateBilling = 0;
  const started = Date.now();

  for (let iteration = 1; iteration <= opts.iterations; iteration += 1) {
    const pool = createPgPool(AI08_URL, 4);
    let seeded: Seeded | null = null;
    try {
      seeded = await seedTask(pool, iteration);
    } finally {
      await pool.end().catch(() => undefined);
    }
    if (seeded === null) throw new Error('seedTask 未返回');
    try {
      const result =
        opts.mode === 'app'
          ? await runAppIteration(seeded, opts, random)
          : await runDbIteration(seeded, opts, random);
      if (result === 'late') late += 1;
      else killed += 1;
      const scan = await scanDuplicates(seeded);
      duplicateVersions += scan.duplicateVersions;
      duplicateBilling += scan.duplicateBilling;
      console.log(
        `[ai08-crash] ${String(iteration)}/${String(opts.iterations)} ${result} ok（重复版本 ${String(scan.duplicateVersions)} / 重复计费 ${String(scan.duplicateBilling)}）`,
      );
    } catch (error) {
      failed += 1;
      console.error(`[ai08-crash] ${String(iteration)}/${String(opts.iterations)} FAILED: ${(error as Error).message}`);
      if (opts.mode === 'db') {
        try {
          restartCluster();
        } catch {
          // 下一轮会再次尝试
        }
      }
    }
  }

  const attempts = killed + failed;
  const report = {
    mode: opts.mode,
    profile: opts.profile,
    iterations: opts.iterations,
    killWindowMs: [opts.killMinMs, opts.killMaxMs],
    seed: opts.seed,
    killed,
    late,
    failed,
    recovered: killed,
    recoveryRate: attempts === 0 ? 0 : Math.round((killed / attempts) * 10_000) / 10_000,
    duplicateVersions,
    duplicateBilling,
    elapsedMs: Date.now() - started,
  };
  console.log(JSON.stringify(report, null, 2));
  if (failed > 0) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error(`[ai08-crash] 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
