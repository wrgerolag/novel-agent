/**
 * redis-stop —— 仅作用于 6380 测试实例的故障注入（S2-QA-03）。
 *
 * - `plan`（默认）：打印目标实例/键数，不做变更；
 * - `shutdown`：`SHUTDOWN NOSAVE`（需 --yes）；
 * - `kill`：按 --pid-file 杀进程（需 --yes）；
 * - AOF 恢复验证：本脚本只负责「杀」，恢复能力由 `pnpm ops:aof-smoke` 覆盖（SET→kill→重启→GET）。
 *
 * 纪律：只允许 6380；6379 是用户实例；执行前必须打印影响范围。
 */
'use strict';

import { readFileSync } from 'node:fs';

import Redis from 'ioredis';

import { assertRedisTestTarget, planLines } from './guard';

const DEFAULT_TARGET = 'redis://127.0.0.1:6380/15';

function arg(key: string, fallback: string): string {
  const hit = process.argv.find((item) => item.startsWith(`--${key}=`));
  return hit === undefined ? fallback : hit.slice(key.length + 3);
}

function hasFlag(key: string): boolean {
  return process.argv.includes(`--${key}`);
}

async function main(): Promise<void> {
  const target = arg('target', DEFAULT_TARGET);
  const action = arg('action', 'plan');
  const url = assertRedisTestTarget(target);
  const client = new Redis(target, { lazyConnect: true, maxRetriesPerRequest: 1 });
  await client.connect();
  const info = await client.info('server');
  const dbSize = await client.dbsize();
  const version = /redis_version:([^\r\n]+)/u.exec(info)?.[1] ?? '?';
  for (const line of planLines({
    kind: 'redis',
    action,
    host: url.hostname,
    port: Number(url.port),
    note: `Redis ${version}，db${url.pathname.replace('/', '') || '0'} 键数 ${String(dbSize)}`,
  })) {
    console.log(line);
  }

  if (action === 'plan' || !hasFlag('yes')) {
    console.log('[fault] dry-run：未执行任何变更。确认无误后加 --yes。');
    client.disconnect();
    return;
  }

  if (action === 'shutdown') {
    await client.shutdown('NOSAVE').catch((error: unknown) => {
      // SHUTDOWN 会直接断开连接，ioredis 抛 connection closed 属预期
      const message = error instanceof Error ? error.message : String(error);
      if (!/closed|ECONNRESET|EPIPE/u.test(message)) throw error;
    });
    console.log('[fault] 已对 6380 测试实例执行 SHUTDOWN NOSAVE');
    console.log('[fault] AOF 恢复验证：pnpm ops:aof-smoke（SET→kill→重启→GET 同键）');
    return;
  }

  if (action === 'kill') {
    const pidFile = arg('pid-file', '');
    if (pidFile === '') throw new Error('kill 必须显式 --pid-file（禁止盲杀进程）');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`pidfile 无效：${pidFile}`);
    client.disconnect();
    process.kill(pid, 'SIGKILL');
    console.log(`[fault] 已 kill -9 6380 测试实例（pid=${String(pid)}）`);
    console.log('[fault] AOF 恢复验证：pnpm ops:aof-smoke');
    return;
  }

  client.disconnect();
  throw new Error(`未知 action：${action}（plan/shutdown/kill）`);
}

void main().catch((error: unknown) => {
  console.error(`[redis-stop] 拒绝/失败：${(error as Error).message}`);
  process.exitCode = 1;
});
