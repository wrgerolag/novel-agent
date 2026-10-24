/**
 * 随包运行时生命周期真库集成测试（S3-APP-01 地基）。
 *
 * 用**已安装的 PG/Redis 二进制** + 一次性数据目录跑两轮：
 * 首轮做 initdb 并起两服务 → 停 → 次轮复用数据目录（不再 initdb）→ 再停。
 * 断言：端口不碰 QA 预留、数据目录落在指定根下、停止后端口释放、URL 与实际端口一致。
 */
import { connect } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { QA_RESERVED_PORTS } from './plan';
import { startRuntime, type RuntimeHandles } from './supervisor';

const PG_ROOT = process.env.NOVEL_PG_ROOT ?? 'C:/Program Files/PostgreSQL/16';
const REDIS_ROOT =
  process.env.NOVEL_REDIS_ROOT ??
  'D:/RedisGo/Redis-8.6.3-Windows-x64-cygwin/Redis-8.6.3-Windows-x64-cygwin';

let dataRoot = '';
const started: RuntimeHandles[] = [];

/** 等待文件/目录出现（Redis AOF 目录晚于 PING 就绪是正常时序）。 */
async function waitForPath(path: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return existsSync(path);
}

function tcpOpen(port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(800, () => {
      socket.destroy();
      resolveOpen(false);
    });
    socket.once('connect', () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once('error', () => resolveOpen(false));
  });
}

function redisPing(port: number): Promise<boolean> {
  return new Promise((resolvePing) => {
    const socket = connect({ host: '127.0.0.1', port });
    let buffer = '';
    socket.setTimeout(1_000, () => {
      socket.destroy();
      resolvePing(false);
    });
    socket.once('connect', () => socket.write('*1\r\n$4\r\nPING\r\n'));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes('PONG')) {
        socket.destroy();
        resolvePing(true);
      }
    });
    socket.once('error', () => resolvePing(false));
  });
}

beforeAll(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'novel-desktop-runtime-'));
});

afterAll(async () => {
  for (const handle of started) await handle.stop().catch(() => undefined);
  if (dataRoot !== '') await rm(dataRoot, { recursive: true, force: true });
});

describe('S3-APP-01 随包 PG/Redis 生命周期', () => {
  it('首轮：initdb 后两服务就绪，端口不碰 QA 预留，停止后端口释放', async () => {
    const handle = await startRuntime({
      runtimeRoot: join(dataRoot, 'runtime-unused'),
      dataRoot: join(dataRoot, 'appdata'),
      pgRootOverride: PG_ROOT,
      redisRootOverride: REDIS_ROOT,
    });
    started.push(handle);

    expect(handle.initdbRan).toBe(true);
    expect(handle.initdbMs ?? 0).toBeGreaterThan(0);
    expect(handle.ports.pg).not.toBe(QA_RESERVED_PORTS.pg);
    expect(handle.ports.redis).not.toBe(QA_RESERVED_PORTS.redis);
    expect(handle.ports.pg).not.toBe(handle.ports.redis);
    expect(handle.databaseUrl).toContain(`:${String(handle.ports.pg)}/`);
    expect(handle.redisUrl).toContain(`:${String(handle.ports.redis)}/`);

    // 数据目录与首启配置确实落在指定根下。
    // Redis 的 appendonlydir 是在 AOF 真正开始写之后才出现的，可能晚于 PING 就绪，
    // 所以这里轮询等待而不是立即断言（此前的偶发红灯就是这个时序造成的）。
    expect(await waitForPath(join(handle.pgDataDir, 'PG_VERSION'))).toBe(true);
    expect(await waitForPath(join(handle.redisDataDir, 'redis.conf'))).toBe(true);
    expect(await waitForPath(join(handle.redisDataDir, 'appendonlydir'))).toBe(true);

    expect(await tcpOpen(handle.ports.pg)).toBe(true);
    expect(await redisPing(handle.ports.redis)).toBe(true);

    const { pg, redis } = handle.ports;
    await handle.stop();
    expect(await tcpOpen(pg)).toBe(false);
    expect(await redisPing(redis)).toBe(false);
  }, 180_000);

  it('④ 磁盘不足：在 initdb 之前拒绝，且不留下已初始化的数据目录', async () => {
    const root = join(dataRoot, 'appdata-diskfull');
    await expect(
      startRuntime({
        runtimeRoot: join(dataRoot, 'runtime-unused'),
        dataRoot: root,
        pgRootOverride: PG_ROOT,
        redisRootOverride: REDIS_ROOT,
        // 注入 8 MB 可用（阈值 512 MB）：真实 statfs 走 startup-fault 的换算，本用例只验证拦截时机。
        freeBytesAt: async () => 8 * 1024 * 1024,
      }),
    ).rejects.toThrow(/磁盘空间不足/u);
    // ①：本轮没跑成 initdb 就失败 ⇒ 回收本次新建的目录，不留半成品（连 pgdata 本身都不该在）。
    expect(existsSync(join(root, 'pgdata'))).toBe(false);
    expect(existsSync(join(root, 'pgdata', 'PG_VERSION'))).toBe(false);
    // 只回收本次的根，不碰调用方传进来的父目录。
    expect(existsSync(dataRoot)).toBe(true);
  }, 30_000);

  it('① 回滚的安全边界：作者已有的目录与其中文件一律不碰', async () => {
    const root = join(dataRoot, 'appdata-existing');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, '旧笔记.txt'), '不要删我', 'utf8');

    await expect(
      startRuntime({
        runtimeRoot: join(dataRoot, 'runtime-unused'),
        dataRoot: root,
        pgRootOverride: PG_ROOT,
        redisRootOverride: REDIS_ROOT,
        freeBytesAt: async () => 1024 * 1024,
      }),
    ).rejects.toThrow(/磁盘空间不足/u);

    expect(existsSync(join(root, '旧笔记.txt')), '已有的用户文件不得被回滚删掉').toBe(true);
    expect(existsSync(join(root, 'pgdata')), '本次新建的空目录应被回收').toBe(false);
  }, 30_000);

  it('次轮：复用同一数据目录（不再 initdb），端口与首轮一致', async () => {
    const first = started[0];
    expect(first).toBeDefined();
    const handle = await startRuntime({
      runtimeRoot: join(dataRoot, 'runtime-unused'),
      dataRoot: join(dataRoot, 'appdata'),
      pgRootOverride: PG_ROOT,
      redisRootOverride: REDIS_ROOT,
    });
    started.push(handle);

    expect(handle.initdbRan, '已有 PG_VERSION 时不得重新 initdb').toBe(false);
    expect(handle.initdbMs).toBeNull();
    expect(handle.ports).toEqual(first?.ports);
    expect(await tcpOpen(handle.ports.pg)).toBe(true);
    expect(await redisPing(handle.ports.redis)).toBe(true);

    await handle.stop();
    expect(await tcpOpen(handle.ports.pg)).toBe(false);
  }, 180_000);
});
