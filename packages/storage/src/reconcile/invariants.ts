/**
 * 不变式 I1–I5 的**可执行判定**（ADR-07 §3；每条都给 SQL，不靠人工视检）。
 *
 * | 编号 | 含义 | 判据 |
 * |---|---|---|
 * | I1 | Redis 键不蕴含「在跑」 | 租约集合 ∩ PG 非 running = ∅；PG 无 running 时租约必须为空 |
 * | I2 | step done ⇒ 同事务已提交版本 | done 且 result_version_id 为空 = 0；且都能 JOIN 到 chapter_versions |
 * | I3 | 租约数与 running 数之差 ∈ {0,1} | running=0 → leases=0；running=1 → leases≤1 |
 * | I4 | 进度单调 | done_units ≤ total_units；跨重启用 snapshotProgress 前后比对 |
 * | I5 | 无孤儿活跃生成 | 活跃 generation 的 task 必须在 running；generating 章节必须有活跃 generation |
 */
'use strict';

import type { Executor } from '../repository/ports';

export type InvariantId = 'I1' | 'I2' | 'I3' | 'I4' | 'I5';

/** 租约键值必须是 uuid（tasks.id），否则视为脏键。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InvariantCheck {
  readonly id: InvariantId;
  readonly pass: boolean;
  /** 人可读的判定结果（含实际计数，便于定位）。 */
  readonly detail: string;
}

export interface InvariantReport {
  readonly pass: boolean;
  readonly checks: readonly InvariantCheck[];
  readonly at: string;
}

/** 租约快照来源（QueueStore 或测试替身）。 */
export interface LeaseSource {
  listLeases(): Promise<{ taskIds: readonly string[]; degraded: boolean }>;
}

async function scalar(executor: Executor, sql: string, params: readonly unknown[] = []): Promise<number> {
  const result = await executor.query<{ n: number }>(sql, params);
  return result.rows[0]?.n ?? -1;
}

/** 判定全部不变式（对账后调用；也可单独作为「健康证据」）。 */
export async function checkInvariants(
  executor: Executor,
  queue: LeaseSource,
): Promise<InvariantReport> {
  const checks: InvariantCheck[] = [];
  const leases = await queue.listLeases();
  const allLeaseIds = [...new Set(leases.taskIds)];
  // Redis 里可能残留非 uuid 的键（历史垃圾 / 人为写入）：不能让它把 SQL 打挂，
  // 而应作为「脏租约」直接判 I1 失败。
  const leaseIds = allLeaseIds.filter((id) => UUID_RE.test(id));
  const malformedLeases = allLeaseIds.length - leaseIds.length;

  // ① I1：租约 ∩ PG 非 running = 0；PG 无 running 时租约必须为空
  const runningCount = await scalar(
    executor,
    "SELECT count(*)::int AS n FROM tasks WHERE status = 'running'",
  );
  const leaseNotRunning =
    leaseIds.length === 0
      ? 0
      : await scalar(
          executor,
          "SELECT count(*)::int AS n FROM tasks WHERE id = ANY($1::uuid[]) AND status <> 'running'",
          [leaseIds],
        );
  const i1 =
    malformedLeases === 0 && leaseNotRunning === 0 && !(runningCount === 0 && leaseIds.length > 0);
  checks.push({
    id: 'I1',
    pass: leases.degraded ? malformedLeases === 0 && leaseNotRunning === 0 : i1,
    detail: `running=${String(runningCount)}，leases=${String(leaseIds.length)}，租约指向非 running=${String(leaseNotRunning)}，非 uuid 脏租约=${String(malformedLeases)}${leases.degraded ? '（Redis 降级：只校验 PG 侧）' : ''}`,
  });

  // ② I2：done 必须有版本，且版本真实存在
  const doneWithoutVersion = await scalar(
    executor,
    "SELECT count(*)::int AS n FROM task_steps WHERE status = 'done' AND result_version_id IS NULL",
  );
  const doneWithMissingVersion = await scalar(
    executor,
    `SELECT count(*)::int AS n FROM task_steps ts
      LEFT JOIN chapter_versions cv ON cv.id = ts.result_version_id
      WHERE ts.status = 'done' AND cv.id IS NULL`,
  );
  checks.push({
    id: 'I2',
    pass: doneWithoutVersion === 0 && doneWithMissingVersion === 0,
    detail: `done 无版本=${String(doneWithoutVersion)}，版本悬空=${String(doneWithMissingVersion)}`,
  });

  // ③ I3：租约数 - running 数 ∈ {0,1}（采样时点：本次对账结束后）
  const leaseCount = leaseIds.length;
  const i3 = runningCount === 0 ? leaseCount === 0 : leaseCount <= runningCount;
  checks.push({
    id: 'I3',
    pass: leases.degraded ? true : i3,
    detail: `running=${String(runningCount)}，leases=${String(leaseCount)}（要求 running=0 → leases=0；running=1 → leases≤1）`,
  });

  // ④ I4：进度单调的结构性部分（跨重启的单调性用 snapshotProgress 前后比对）
  const overProgress = await scalar(
    executor,
    'SELECT count(*)::int AS n FROM tasks WHERE done_units > total_units',
  );
  checks.push({
    id: 'I4',
    pass: overProgress === 0,
    detail: `done_units > total_units 的任务=${String(overProgress)}（跨重启单调性由 snapshotProgress 比对）`,
  });

  // ⑤ I5：无孤儿活跃生成（C3 那个 P0 缺陷的守门断言）
  const orphanGenerations = await scalar(
    executor,
    `SELECT count(*)::int AS n FROM generations g
      WHERE g.status IN ('queued', 'running', 'paused')
        AND (g.task_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM tasks t WHERE t.id = g.task_id AND t.status = 'running'))`,
  );
  const stuckChapters = await scalar(
    executor,
    `SELECT count(*)::int AS n FROM chapters c
      WHERE c.status = 'generating'
        AND NOT EXISTS (
          SELECT 1 FROM generations g
           WHERE g.chapter_id = c.id AND g.status IN ('queued', 'running', 'paused'))`,
  );
  checks.push({
    id: 'I5',
    pass: orphanGenerations === 0 && stuckChapters === 0,
    detail: `孤儿活跃生成=${String(orphanGenerations)}，卡在 generating 的章节=${String(stuckChapters)}`,
  });

  return {
    pass: checks.every((c) => c.pass),
    checks,
    at: new Date().toISOString(),
  };
}

/** 进度快照（I4 跨重启比对的载体：崩溃前取一次、恢复后取一次）。 */
export interface ProgressSnapshot {
  readonly takenAt: string;
  readonly tasks: Readonly<Record<string, { doneUnits: number; currentUnit: string | null; rowVersion: number }>>;
  readonly chapters: Readonly<Record<string, { status: string; currentVersionId: string | null; rowVersion: number }>>;
  readonly doneSteps: readonly string[];
}

export async function snapshotProgress(executor: Executor): Promise<ProgressSnapshot> {
  const tasks = await executor.query<{
    id: string;
    done_units: number;
    current_unit: string | null;
    row_version: number;
  }>('SELECT id, done_units, current_unit, row_version FROM tasks');
  const chapters = await executor.query<{
    id: string;
    status: string;
    current_version_id: string | null;
    row_version: number;
  }>('SELECT id, status, current_version_id, row_version FROM chapters');
  const steps = await executor.query<{ task_id: string; unit_key: string }>(
    "SELECT task_id, unit_key FROM task_steps WHERE status = 'done'",
  );

  return {
    takenAt: new Date().toISOString(),
    tasks: Object.fromEntries(
      tasks.rows.map((r) => [
        r.id,
        { doneUnits: r.done_units, currentUnit: r.current_unit, rowVersion: r.row_version },
      ]),
    ),
    chapters: Object.fromEntries(
      chapters.rows.map((r) => [
        r.id,
        { status: r.status, currentVersionId: r.current_version_id, rowVersion: r.row_version },
      ]),
    ),
    doneSteps: steps.rows.map((r) => `${r.task_id}:${r.unit_key}`).sort(),
  };
}

/** I4 跨重启判定的豁免白名单动作（显式 rollback/cancel 才允许进度回退）。 */
export const PROGRESS_ROLLBACK_ACTIONS = ['chapter_rollback', 'task_cancelled'] as const;

export interface MonotonicViolation {
  readonly kind: 'done_units' | 'done_steps' | 'current_version';
  readonly target: string;
  readonly before: string;
  readonly after: string;
}

/** 比对两次快照：除白名单动作外，进度不允许回退。 */
export function diffProgress(before: ProgressSnapshot, after: ProgressSnapshot): MonotonicViolation[] {
  const violations: MonotonicViolation[] = [];

  for (const [id, prev] of Object.entries(before.tasks)) {
    const next = after.tasks[id];
    if (next === undefined) continue;
    if (next.doneUnits < prev.doneUnits) {
      violations.push({
        kind: 'done_units',
        target: id,
        before: String(prev.doneUnits),
        after: String(next.doneUnits),
      });
    }
  }

  const afterSteps = new Set(after.doneSteps);
  for (const step of before.doneSteps) {
    if (!afterSteps.has(step)) {
      violations.push({ kind: 'done_steps', target: step, before: 'done', after: 'missing' });
    }
  }

  for (const [id, prev] of Object.entries(before.chapters)) {
    const next = after.chapters[id];
    if (next === undefined) continue;
    // 只把「版本丢失」算回退；换到更新的版本是正常前进（版本号单调由唯一约束保证）
    if (prev.currentVersionId !== null && next.currentVersionId === null) {
      violations.push({
        kind: 'current_version',
        target: id,
        before: prev.currentVersionId,
        after: 'null',
      });
    }
  }

  return violations;
}
