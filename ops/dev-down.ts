#!/usr/bin/env tsx
/**
 * ops/dev-down —— 停 dev-up 拉起的服务与 Redis（S1-INF-03 附赠，运维卫生用）。
 *
 * - 只停 ops 写下的 pidfile 对应进程（ops/server.pid / ops/redis-dev.pid），
 *   tasklist 校验 ImageName 后 kill，绝不碰系统服务与他人实例
 * - 架构 §4 未列此脚本，但 dev-up 是常驻编排，没有配对停止手段会留孤儿进程
 */
'use strict';

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOwnRedisPid, stopRedis } from './lib/redis-dev';

const repoRoot = ((): string => {
  let dir = fileURLToPath(new URL('.', import.meta.url));
  while (true) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = join(dir, '..');
    if (parent === dir) throw new Error('找不到仓库根');
    dir = parent;
  }
})();

function killRecorded(pidFile: string, imageNames: readonly string[]): { pid: number; killed: boolean } {
  const path = join(repoRoot, 'ops', pidFile);
  if (!existsSync(path)) return { pid: 0, killed: false };
  const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return { pid: 0, killed: false };
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).toLowerCase();
    if (!imageNames.some((name) => out.includes(name.toLowerCase()))) {
      return { pid, killed: false };
    }
    // /T 连子进程一起杀：tsx 可能再 fork 一层 node，只杀父进程会留孤儿占用 7801
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8' });
    return { pid, killed: true };
  } catch {
    return { pid, killed: false };
  } finally {
    unlinkSync(path);
  }
}

async function main(): Promise<void> {
  const server = killRecorded('server.pid', ['node.exe', 'pnpm.exe', 'tsx.exe']);
  const redisPid = readOwnRedisPid();
  const redis = redisPid !== null ? stopRedis() : { pid: 0, killed: false };
  const report = {
    server: { pid: server.pid, killed: server.killed },
    redis: { pid: redis.pid, killed: redis.killed },
    note: '只停 ops 记录的 PID；系统服务 / 他人实例不碰',
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`dev-down 失败：${(error as Error).message}\n`);
  process.exit(1);
});
