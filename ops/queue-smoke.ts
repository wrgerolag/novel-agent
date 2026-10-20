#!/usr/bin/env tsx
/**
 * ops/queue-smoke —— 真实 Redis 上的队列三原语冒烟（S1-DATA-03 验收①④的活体验证）。
 *
 * 与集成测试的分工：集成测试用命令层替身精确控制「何时丢键、何时抛错」（可重复）；
 * 本脚本打**真实 6379**，验证 LPUSH/BRPOP、SET NX PX、PUBLISH、FLUSHDB 在
 * cygwin Redis 8.6.3 上真有这三条语义（替身无法证明协议层正确）。
 *
 * 流程：起实例 → 清键空间 → 从 PG 的 queued 重建 → 断言条数一致 → 租约互斥 → 广播 → 清理临时数据
 * 退出码：0 = 全过；1 = 有断言失败；2 = Redis 起不来。
 */
'use strict';

import { loadConfig } from '@novel/server';
import { createPgPool, createRedisQueue } from '@novel/storage';
import { ensureRedisRunning } from './lib/redis-dev';
import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

function assert(condition: boolean, message: string, failures: string[]): void {
  if (!condition) failures.push(message);
  process.stderr.write(`${condition ? '✅' : '❌'} ${message}\n`);
}

async function main(): Promise<void> {
  const failures: string[] = [];
  const started = await ensureRedisRunning().catch((error: unknown) => {
    process.stderr.write(`Redis 无法启动：${(error as Error).message}\n`);
    return null;
  });
  if (started === null) process.exit(2);

  const config = loadConfig();
  const target = parseTarget(process.argv.slice(2), 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const queue = createRedisQueue({
    url: config.redisUrl,
    runnerId: `queue-smoke-${String(process.pid)}`,
  });

  let workId: string | null = null;
  try {
    // 造一条 queued 任务（冒烟结束后删除）
    const work = await pool.query<{ id: string }>(
      `INSERT INTO works (title, status) VALUES ('队列冒烟临时作品', 'draft') RETURNING id`,
    );
    workId = work.rows[0]?.id ?? null;
    const task = await pool.query<{ id: string }>(
      `INSERT INTO tasks (work_id, type, status, total_units)
       VALUES ($1, 'queue_smoke', 'queued', 1) RETURNING id`,
      [workId],
    );
    const taskId = task.rows[0]?.id ?? '';

    // ① 键空间清空（只清本项目；redis-rebuild 的同一步）
    const reset = await queue.reset();
    assert(reset.degraded === false && reset.backend === 'redis', '真实 Redis 可用（backend=redis）', failures);

    // ② 从 PG 重建唤醒队列
    const queued = await pool.query<{ id: string }>(
      "SELECT id FROM tasks WHERE status = 'queued' ORDER BY created_at",
    );
    const ids = queued.rows.map((r) => r.id);
    const rebuilt = await queue.rebuildWake(ids);
    assert(rebuilt.rebuilt === ids.length, `重建条数 == PG queued 数（${String(ids.length)}）`, failures);

    const wake = await queue.wakeLength();
    assert(wake.length === ids.length && !wake.degraded, `queue:wake 实际长度 == ${String(ids.length)}`, failures);

    // ③ 唤醒信号可被取走（LPUSH + BRPOP 语义）
    const drained = await queue.drainWake(0);
    assert(drained.taskId !== null && !drained.degraded, 'drainWake 取到唤醒信号（LPUSH/BRPOP 真通）', failures);

    // ④ 租约互斥（SET NX PX）
    const first = await queue.acquireLease(taskId);
    assert(first.acquired && !first.degraded, 'acquireLease 首次成功（SET NX）', failures);
    const second = await queue.acquireLease(taskId);
    assert(!second.acquired && second.owner !== null, 'acquireLease 二次失败且能读到持有者', failures);
    const renewed = await queue.renewLease(taskId);
    assert(renewed.renewed, 'renewLease 续租成功（PEXPIRE）', failures);

    // ⑤ 广播（PUBLISH）
    const broadcast = await queue.broadcast(taskId, { type: 'queue_smoke' });
    assert(broadcast.degraded === false, 'broadcast 走真实 PUBLISH', failures);

    // ⑥ 释放租约后租约表为空
    await queue.releaseLease(taskId);
    const leases = await queue.listLeases();
    assert(leases.taskIds.length === 0, 'releaseLease 后租约清零', failures);

    process.stdout.write(
      `${JSON.stringify(
        {
          target,
          database: targetDatabaseName(target),
          redisPid: started.pid,
          startedNow: started.started,
          queued: ids.length,
          rebuilt: rebuilt.rebuilt,
          ok: failures.length === 0,
          failures,
        },
        null,
        2,
      )}\n`,
    );
    if (failures.length > 0) process.exitCode = 1;
  } finally {
    // 清理临时数据（作品级联任务）
    if (workId !== null) {
      await pool.query('DELETE FROM works WHERE id = $1', [workId]).catch(() => undefined);
    }
    await queue.reset().catch(() => undefined);
    await queue.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`queue-smoke 失败：${(error as Error).message}\n`);
  process.exit(1);
});
