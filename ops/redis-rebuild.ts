#!/usr/bin/env tsx
/**
 * ops/redis-rebuild —— 从 PG 一键重建 Redis 队列（ADR-20 / S1-DATA-03 验收④）。
 *
 * 步骤（严格按 ADR-20 原文）：
 *   1) **只清本项目 key space**（队列/租约/广播，同一个 FLUSHDB；不碰其他 key 前缀）
 *   2) `tasks(status='queued')` → 逐条 LPUSH `queue:wake`
 *   3) `tasks(status='running')` → **不重建任何租约**（ADR-07 的 boot reconcile 会把它们置 paused）
 *   4) `queue:delayed`：当前 schema 没有 `retry_at`/`next_retry_at` 列（重试调度归 S2），
 *      故重建 0 条并在报告里显式说明——**不伪造一个空含义的集合**
 *   5) 缓存类（模型表/价目表）不重建（TTL ≤60s 自然过期）
 *   6) 报告：queued / rebuilt / leases / 耗时 / 是否降级；**rebuilt ≠ queued 即退出码 1**
 *
 * 为什么这条命令必须存在：Redis 的 AOF 只是「少等 5s」的优化，**正确性靠 PG 重建**（ADR-20）。
 *
 * 用法：pnpm redis:rebuild [--target=dev|test|e2e]
 */
'use strict';

import { loadConfig } from '@novel/server';
import { createPgPool, createRedisQueue } from '@novel/storage';
import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

async function main(): Promise<void> {
  const started = Date.now();
  const config = loadConfig();
  const target = parseTarget(process.argv.slice(2), 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const queue = createRedisQueue({
    url: config.redisUrl,
    runnerId: `redis-rebuild-${String(process.pid)}`,
  });

  try {
    // 1) 清空本项目键空间（队列/租约/广播都在此，可丢层）
    const flushed = await queue.reset();

    // 2) queued → queue:wake
    const queued = await pool.query<{ id: string }>(
      "SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at",
    );
    const queuedIds = queued.rows.map((r) => r.id);
    const rebuilt = await queue.rebuildWake(queuedIds);

    // 3) running 不重建租约（由 boot reconcile 置 paused）
    const running = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM tasks WHERE status = 'running'",
    );
    const runningCount = running.rows[0]?.n ?? 0;

    // 4) delayed：schema 无 retry_at，按「不重建」如实报告
    const delayedRebuilt = 0;

    // 5) 残留校验：唤醒条数必须等于 queued；租约必须为空
    const wake = await queue.wakeLength();
    const leases = await queue.listLeases();
    const residual = Math.abs(wake.length - queuedIds.length) + leases.taskIds.length;

    const report = {
      target,
      database: targetDatabaseName(target),
      redis: { backend: flushed.backend, degraded: flushed.degraded, reason: flushed.reason ?? null },
      queued: queuedIds.length,
      rebuilt: rebuilt.rebuilt,
      runningSkipped: runningCount,
      delayedRebuilt,
      delayedNote: 'tasks 表无 retry_at/next_retry_at 列，重试延迟集合归 S2；此处重建 0 条',
      wakeLengthAfter: wake.length,
      leasesAfter: leases.taskIds.length,
      residualKeys: residual,
      durationMs: Date.now() - started,
      ok: residual === 0 && rebuilt.rebuilt === queuedIds.length,
    };

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) {
      process.stderr.write('redis-rebuild：重建条数与 PG queued 不一致（见 residualKeys）\n');
      process.exitCode = 1;
    }
  } finally {
    await queue.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`redis-rebuild 失败：${(error as Error).message}\n`);
  process.exit(1);
});
