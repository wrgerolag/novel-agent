/**
 * QA-01 独立 Redis 6380 测试实例（appendonly yes、独立 dir/dbfilename）。
 *
 * 纪律：
 * - 只用 8.6.3 绝对路径（assertRedisBinary），绝不使用安装目录 conf；
 * - 6379 是用户手工实例，本脚本不连、不杀、不清；
 * - 连通性用 TCP connect（不用 redis-cli 子进程做 probe）；AOF 用 INFO 断言。
 */
'use strict';

import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import {
  assertRedisBinary,
  findRepoRoot,
  REDIS_CLI,
  REDIS_SERVER,
} from './lib/redis-dev';

const repoRoot = findRepoRoot(join(process.cwd(), 'ops'));
const CONF_PATH = join(repoRoot, 'ops', 'redis-test.conf');
const DATA_DIR = join(repoRoot, 'data', 'redis-test');
const PID_PATH = join(repoRoot, 'ops', 'redis-test.pid');
const HOST = '127.0.0.1';
const PORT = 6380;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probePort(timeoutMs = 500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: HOST, port: PORT });
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function ensureRunning(): Promise<{ pid: number | null; started: boolean }> {
  if (await probePort()) return { pid: null, started: false };
  mkdirSync(DATA_DIR, { recursive: true });
  const child = spawn(REDIS_SERVER, ['ops/redis-test.conf'], {
    cwd: repoRoot,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  if (child.pid !== undefined) writeFileSync(PID_PATH, String(child.pid), 'utf8');
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await probePort()) return { pid: child.pid ?? null, started: true };
    await sleep(100);
  }
  throw new Error('6380 Redis 启动后 5s 内未监听');
}

function assertAof(): void {
  const info = execFileSync(
    REDIS_CLI,
    ['-h', HOST, '-p', String(PORT), 'INFO', 'persistence'],
    { encoding: 'utf8' },
  );
  if (!/aof_enabled:1/u.test(info)) throw new Error('6380 Redis AOF 未启用（appendonly yes 未生效）');
}

async function main(): Promise<void> {
  assertRedisBinary();
  const result = await ensureRunning();
  assertAof();
  console.log(
    JSON.stringify(
      {
        ok: true,
        port: PORT,
        pid: result.pid,
        started: result.started,
        conf: CONF_PATH,
        dataDir: DATA_DIR,
        aof: true,
      },
      null,
      2,
    ),
  );
}

void main().catch((error: unknown) => {
  console.error(`test-redis-init 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
