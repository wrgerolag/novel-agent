#!/usr/bin/env tsx
/**
 * ops/redis-aof-smoke —— Redis AOF 生效验证 + kill -9 重启冒烟（S1-INF-03 验收③ / ADR-20 问题 6）。
 *
 * 1. 断言 redis-cli 为锁定的 8.6.3（PATH 3.0.504 是陷阱）
 * 2. 拉起/确认 ops 管理的开发实例（ops/redis-dev.conf）
 * 3. INFO persistence 断言 aof_enabled:1（appendonly yes + everysec 生效）
 * 4. SET 探针键 → 等 1.5s（越过 everysec 窗口）→ kill -9 → 重启（同 conf/dir）
 * 5. GET 探针键：仍在 → PASS；丢失 → FAIL
 *
 * 用法：pnpm ops:aof-smoke
 */
'use strict';

import {
  assertRedisBinary,
  ensureRedisConf,
  ensureRedisRunning,
  probeRedis,
  readOwnRedisPid,
  redisAofEnabled,
  redisCli,
  stopRedis,
  waitForRedisDown,
} from './lib/redis-dev';

const PROBE_KEY = 'novel:smoke:aof-probe';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  // 1) 版本断言（锁定 8.6.3）
  assertRedisBinary();

  // 2) 确保 ops 管理的实例在跑
  const own = readOwnRedisPid();
  if ((await probeRedis()) && own === null) {
    process.stderr.write(
      `127.0.0.1:6379 上已有 Redis 但非 ops 管理（无有效 pidfile）——冒烟需要 ops 管理的实例，请先手动停止\n`,
    );
    process.exit(2);
  }
  const { started } = await ensureRedisRunning();

  // 3) aof_enabled 断言（"改配置后 INFO persistence 断言"）
  const aofEnabled = redisAofEnabled();
  if (!aofEnabled) {
    process.stderr.write('aof_enabled 不为 1：ops/redis-dev.conf 的 appendonly yes 未生效\n');
    process.exit(1);
  }

  // 4) SET 探针键 → 越过 everysec fsync 窗口 → kill -9 → 重启
  const probeValue = `ok-${Date.now()}`;
  redisCli(['SET', PROBE_KEY, probeValue]);
  await sleep(1500); // everysec：等待 AOF fsync 追上
  const killed = stopRedis();
  if (!killed.killed) throw new Error('kill -9 未执行（pidfile 无效）');
  // cygwin 进程退出可能滞后：等端口真正释放后再重启，避免撞上旧实例
  if (!(await waitForRedisDown(5000))) {
    throw new Error(`PID ${killed.pid} 已被 kill 但 5s 内端口未释放`);
  }
  ensureRedisConf();
  const restarted = await ensureRedisRunning();

  // 5) 键仍在？
  const survived = redisCli(['GET', PROBE_KEY]);
  const pass = survived === probeValue;
  const report = {
    pass,
    aofEnabled,
    killedPid: killed.pid,
    restartedPid: restarted.pid,
    restartedStarted: started,
    keySurvived: pass,
    probeValue: pass ? probeValue : `expected=${probeValue} actual=${survived}`,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  // 清理探针键（不影响判定）
  if (pass) redisCli(['DEL', PROBE_KEY]);
  process.exit(pass ? 0 : 1);
}

void main().catch((error: unknown) => {
  process.stderr.write(`AOF 冒烟失败：${(error as Error).message}\n`);
  process.exit(1);
});
