/**
 * PG ↔ Redis 对账（ADR-07 §1/§2 逐条实现）。
 *
 * 两条入口：
 * - `reconcileOnBoot`：listen **之前**跑，暴力复位（PG 为准）。含 C3 的第 0 步——
 *   先修「孤儿活跃生成 / 卡在 generating 的章节」，否则一次 SIGKILL 会让该章永远撞
 *   `ux_active_generation` 且不报错（P0 缺陷）。
 * - `reconcileTick`：每 30s 跑，只做「修偏」，不做业务决策（a/b/c/d 四项）。
 *
 * 返回 `{repaired, drifted, details}`（契约 §6 / 接口 56）：
 * - `drifted` = **发现**的不一致数（含修不好的）
 * - `repaired` = **改掉**的行/键数
 * 两者不等时说明存在「修不动」的项（例如 Redis 降级、租约被别人持有），details 里有原因。
 */
'use strict';

import type { QueueStore } from '../redis/queue';
import type { Executor } from '../repository/ports';
import { checkInvariants, type InvariantReport } from './invariants';

export type ReconcileScope = 'queue' | 'all';
export type ReconcileMode = 'boot' | 'tick';

export interface ReconcileDetail {
  /** 步骤标识（0/orphan_generation、1/reset_running、2/rebuild_wake、a~d）。 */
  readonly step: string;
  readonly action: string;
  /** 发现的不一致数。 */
  readonly drifted: number;
  /** 实际修复数。 */
  readonly repaired: number;
  readonly note?: string;
}

export interface ReconcileReport {
  readonly mode: ReconcileMode;
  readonly scope: ReconcileScope;
  readonly repaired: number;
  readonly drifted: number;
  readonly details: readonly ReconcileDetail[];
  readonly invariants: InvariantReport;
  readonly queueBackend: 'redis' | 'memory';
  readonly at: string;
}

export interface ReconcileOptions {
  /** heartbeat 失联阈值（默认 60s，ADR-07）。 */
  readonly heartbeatTimeoutMs?: number;
  /** 是否在报告里附不变式检查（默认 true；高频 tick 可关掉省一次扫描）。 */
  readonly checkInvariant?: boolean;
}

const MAX_DETAILS = 50;

async function audit(
  executor: Executor,
  action: string,
  target: string | null,
  detail: Record<string, unknown>,
): Promise<void> {
  await executor.query(
    `INSERT INTO audit_log (actor, action, target, detail_json)
     VALUES ('system', $1, $2, $3::jsonb)`,
    [action, target, JSON.stringify(detail)],
  );
}

/** 启动期对账（§11 启动序：listen 之前；PG 可达才跑）。 */
export async function reconcileOnBoot(
  executor: Executor,
  queue: QueueStore,
  options: ReconcileOptions = {},
): Promise<ReconcileReport> {
  const details: ReconcileDetail[] = [];

  // ── 第 0 步（C3）：孤儿活跃生成 → aborted；卡住的章节 → draft ──
  // 判定口径（与 ADR-07 原文的一处修正）：**boot 时任何 running 任务都是上次进程的遗物**
  // （第 1 步会把它复位成 paused），因此此刻所有活跃 generation 都已是孤儿。
  // 若照 ADR 原文「排除 task 仍为 running 的」写，第 1 步复位后它们立刻变成孤儿，I5 必失败。
  const orphanGen = await executor.query<{ id: string }>(
    `UPDATE generations
        SET status = 'aborted', error_code = 'E_QUEUE_LOST', abort_reason = 'orphan_boot',
            updated_at = now()
      WHERE status IN ('queued', 'running', 'paused')
      RETURNING id`,
  );
  const stuckChapters = await executor.query<{ id: string }>(
    `UPDATE chapters
        SET status = 'draft', row_version = row_version + 1, updated_at = now()
      WHERE status = 'generating'
        AND NOT EXISTS (
          SELECT 1 FROM generations g
           WHERE g.chapter_id = chapters.id AND g.status IN ('queued', 'running', 'paused'))
      RETURNING id`,
  );
  details.push({
    step: '0/orphan_generation',
    action: '活跃生成置 aborted；generating 章节复位 draft',
    drifted: orphanGen.rows.length + stuckChapters.rows.length,
    repaired: orphanGen.rows.length + stuckChapters.rows.length,
    note: `gen=${String(orphanGen.rows.length)}, ch=${String(stuckChapters.rows.length)}`,
  });
  if (orphanGen.rows.length + stuckChapters.rows.length > 0) {
    await audit(executor, 'task_reconciled', null, {
      reason: 'orphan_generation',
      gen: orphanGen.rows.length,
      ch: stuckChapters.rows.length,
      mode: 'boot',
    });
  }

  // ── 第 1 步：running 任务一律置 paused（上次进程未优雅退出） ──
  const resetTasks = await executor.query<{ id: string }>(
    `UPDATE tasks
        SET status = 'paused', paused_at = now(), error_code = 'E_QUEUE_LOST',
            row_version = row_version + 1, updated_at = now()
      WHERE status = 'running'
      RETURNING id`,
  );
  for (const row of resetTasks.rows) {
    await audit(executor, 'task_reconciled', row.id, { reason: 'boot', mode: 'boot' });
  }
  details.push({
    step: '1/reset_running',
    action: 'running → paused（E_QUEUE_LOST）',
    drifted: resetTasks.rows.length,
    repaired: resetTasks.rows.length,
  });

  // ── 第 1b 步：档案抽取运行的落账 ──
  // 运行行只由抽取循环自己收尾。进程被结束时它还停在 `running`，而续跑看到 `running` 就报
  // 「该抽取正在进行中」409——作者既看不到这批到底抽到哪，也没法接着跑，等于把已完成的部分锁死。
  // 启动时不存在任何活着的执行器，所以所有 `running` 运行都是上次进程的遗物：按收据重算计数并落 failed。
  const orphanRuns = await executor.query<{ id: string }>(
    `UPDATE archive_extraction_runs r
        SET status = 'failed',
            error_code = 'E_QUEUE_LOST',
            finished_at = now(),
            done_chapters = (SELECT count(*) FROM archive_extraction_steps x
                              WHERE x.run_id = r.id AND x.status = 'done'),
            skipped_chapters = (SELECT count(*) FROM archive_extraction_steps x
                                 WHERE x.run_id = r.id AND x.status = 'skipped'
                                   AND x.error_code = 'E_ARCHIVE_EMPTY')
      WHERE r.status = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM tasks t WHERE t.id = r.task_id AND t.status = 'running'
        )
      RETURNING r.id`,
  );
  for (const row of orphanRuns.rows) {
    await audit(executor, 'task_reconciled', row.id, { reason: 'orphan_extraction_run', mode: 'boot' });
  }
  if (orphanRuns.rows.length > 0) {
    details.push({
      step: '1b/reset_extraction_runs',
      action: 'archive_extraction_runs running → failed（E_QUEUE_LOST，计数按收据重算）',
      drifted: orphanRuns.rows.length,
      repaired: orphanRuns.rows.length,
    });
  }

  // ── 第 2 步：按 PG 的 queued 集合重建唤醒队列（Redis 可能全丢） ──
  const queued = await executor.query<{ id: string }>(
    "SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at",
  );
  const queuedIds = queued.rows.map((r) => r.id);
  const wakeBefore = await queue.wakeLength();
  const rebuilt = await queue.rebuildWake(queuedIds);
  const wakeDrift = wakeBefore.length === queuedIds.length ? 0 : Math.abs(queuedIds.length - wakeBefore.length);
  details.push({
    step: '2/rebuild_wake',
    action: 'queue:wake ← tasks(status=queued)',
    drifted: wakeDrift,
    repaired: rebuilt.rebuilt,
    note: `queued=${String(queuedIds.length)}, before=${String(wakeBefore.length)}, backend=${rebuilt.backend}${rebuilt.degraded ? '（降级：进程内队列）' : ''}`,
  });

  // ── 第 3 步：清理孤儿租约（先扫 PG 再删键，不反向） ──
  const leases = await queue.listLeases();
  const live = new Set(
    (
      await executor.query<{ id: string }>("SELECT id FROM tasks WHERE status = 'running'")
    ).rows.map((r) => r.id),
  );
  const orphanLeases = leases.taskIds.filter((id) => !live.has(id));
  for (const id of orphanLeases) await queue.releaseLease(id);
  details.push({
    step: '3/clear_orphan_lease',
    action: 'DEL lease:task:*（PG 中不在 running 的）',
    drifted: orphanLeases.length,
    repaired: orphanLeases.length,
    ...(leases.degraded ? { note: 'Redis 降级：租约在内存后端，已随之清空' } : {}),
  });

  return finish('boot', 'all', details, queue, executor, options);
}

/** 运行期对账（每 30s；a/b/c/d 四项）。 */
export async function reconcileTick(
  executor: Executor,
  queue: QueueStore,
  options: ReconcileOptions = {},
): Promise<ReconcileReport> {
  const details: ReconcileDetail[] = [];
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 60_000;

  // a) PG 说 running 但无租约 → 尝试重新获取（拿不到说明别人在跑）
  const running = await executor.query<{ id: string }>("SELECT id FROM tasks WHERE status = 'running'");
  let leaseMissing = 0;
  let leaseRepaired = 0;
  for (const row of running.rows) {
    const has = await queue.hasLease(row.id);
    if (has.present) continue;
    leaseMissing += 1;
    const acquired = await queue.acquireLease(row.id);
    if (acquired.acquired) leaseRepaired += 1;
  }
  details.push({
    step: 'a/lease_reacquire',
    action: 'running 任务缺租约 → SET NX PX 重取',
    drifted: leaseMissing,
    repaired: leaseRepaired,
    ...(leaseMissing === leaseRepaired ? {} : { note: `${String(leaseMissing - leaseRepaired)} 个租约被其他执行者持有` }),
  });

  // b) running 且 heartbeat 超时 → paused（执行者失联）
  const stale = await executor.query<{ id: string }>(
    `UPDATE tasks
        SET status = 'paused', paused_at = now(), error_code = 'E_QUEUE_LOST',
            row_version = row_version + 1, updated_at = now()
      WHERE status = 'running'
        AND (heartbeat_at IS NULL OR heartbeat_at < now() - ($1::int * interval '1 millisecond'))
      RETURNING id`,
    [heartbeatTimeoutMs],
  );
  for (const row of stale.rows) {
    await audit(executor, 'task_reconciled', row.id, { reason: 'heartbeat_timeout', mode: 'tick' });
    await queue.broadcast(row.id, { type: 'task_paused', reason: 'E_QUEUE_LOST' });
    await queue.releaseLease(row.id);
  }
  details.push({
    step: 'b/heartbeat_timeout',
    action: 'running 且 heartbeat 超时 → paused',
    drifted: stale.rows.length,
    repaired: stale.rows.length,
    note: `阈值 ${String(heartbeatTimeoutMs)}ms`,
  });

  // c) PG 说 queued 但唤醒队列条数不足 → 整体重建（「Redis 丢数据后自愈」的关键一条）
  const queued = await executor.query<{ id: string }>(
    "SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at",
  );
  const queuedIds = queued.rows.map((r) => r.id);
  const wake = await queue.wakeLength();
  const missingWake = queuedIds.length - wake.length;
  let wakeRepaired = 0;
  if (missingWake > 0) {
    const rebuilt = await queue.rebuildWake(queuedIds);
    wakeRepaired = rebuilt.rebuilt;
  }
  details.push({
    step: 'c/rebuild_wake',
    action: 'queued 多于 queue:wake → 重建唤醒队列',
    drifted: Math.max(missingWake, 0),
    repaired: wakeRepaired,
    note: `queued=${String(queuedIds.length)}, wake=${String(wake.length)}, backend=${wake.degraded ? 'memory' : 'redis'}`,
  });

  // d) PG 说 paused/completed/failed 但租约还在 → 释放（不改 PG 状态）
  const leases = await queue.listLeases();
  const notRunning = new Set(
    (
      await executor.query<{ id: string }>("SELECT id FROM tasks WHERE status <> 'running'")
    ).rows.map((r) => r.id),
  );
  const staleLeases = leases.taskIds.filter((id) => notRunning.has(id));
  for (const id of staleLeases) await queue.releaseLease(id);
  details.push({
    step: 'd/release_stale_lease',
    action: 'PG 已不在 running 的租约 → DEL',
    drifted: staleLeases.length,
    repaired: staleLeases.length,
  });

  return finish('tick', 'queue', details, queue, executor, options);
}

async function finish(
  mode: ReconcileMode,
  scope: ReconcileScope,
  details: readonly ReconcileDetail[],
  queue: QueueStore,
  executor: Executor,
  options: ReconcileOptions,
): Promise<ReconcileReport> {
  const invariants =
    options.checkInvariant === false
      ? { pass: true, checks: [], at: new Date().toISOString() }
      : await checkInvariants(executor, queue);

  return {
    mode,
    scope,
    repaired: details.reduce((sum, d) => sum + d.repaired, 0),
    drifted: details.reduce((sum, d) => sum + d.drifted, 0),
    details: details.slice(0, MAX_DETAILS),
    invariants,
    queueBackend: queue.backend(),
    at: new Date().toISOString(),
  };
}
