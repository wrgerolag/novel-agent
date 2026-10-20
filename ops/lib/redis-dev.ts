/**
 * 开发 Redis 实例管理（S1-INF-03 / ADR-20 问题 6 / 架构 §4）。
 *
 * 硬约束（环境报告 §5.2）：
 * - 一律锁 8.6.3 绝对路径；PATH 上的 3.0.504 是陷阱，脚本开头断言 --version
 * - 用项目内独立 conf（ops/redis-dev.conf：appendonly yes / appendfsync everysec /
 *   独立 dir 指向项目外临时目录 / dbfilename redis-dev.rdb）
 * - 绝不使用安装目录 redis.conf、绝不写安装目录
 * - 启动前删 stale pid；只 kill 本脚本写下 pidfile 的进程（tasklist 校验 ImageName）
 *
 * 探测方式说明（2026-10-20 实测）：**不用 redis-cli 子进程做连通性探测**——
 * 本机 cygwin redis-cli 单次启动常 >500ms，execFileSync+timeout 会恒定 ETIMEDOUT
 * （表现为「Redis 已起但 5s 内未响应 PING」的假故障）。改用纯 TCP connect，
 * 毫秒级且不受子进程启动抖动影响；redis-cli 只用于 INFO/GET/SET 这类需要协议的命令。
 */
'use strict';

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Redis 8.6.3 绝对路径（cygwin 构建；版本不符即拒绝，见 assertRedisBinary）。 */
export const REDIS_863_DIR =
  'D:/RedisGo/Redis-8.6.3-Windows-x64-cygwin/Redis-8.6.3-Windows-x64-cygwin';
export const REDIS_CLI = `${REDIS_863_DIR}/redis-cli.exe`;
export const REDIS_SERVER = `${REDIS_863_DIR}/redis-server.exe`;
export const REDIS_EXPECTED_VERSION = '8.6.3';

/** 开发实例参数（架构 §4：与 6380 测试实例、5433 PG 测试集群区分）。 */
export const REDIS_DEV_PORT = 6379;
export const REDIS_DEV_HOST = '127.0.0.1';
export const REDIS_DEV_DBFILENAME = 'redis-dev.rdb';

/** 仓库根（从 ops/lib/ 向上找 pnpm-workspace.yaml）。 */
export function findRepoRoot(startDir: string): string {
  let dir = startDir;
  while (true) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = join(dir, '..');
    if (parent === dir) throw new Error('找不到仓库根（pnpm-workspace.yaml）');
    dir = parent;
  }
}

const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url))); // ops/lib → 仓库根

/** 项目内独立 conf 与 pidfile（ops/*.pid 已被 .gitignore 覆盖）。 */
export const REDIS_CONF_PATH = join(repoRoot, 'ops', 'redis-dev.conf');
export const REDIS_PID_PATH = join(repoRoot, 'ops', 'redis-dev.pid');

/** 数据目录：项目外临时目录（环境报告 §5.2：不落库内）。 */
export const REDIS_DEV_DATA_DIR = join(tmpdir(), 'novel-redis-dev');

/** Windows 路径 → 正斜杠（cygwin 程序对反斜杠不稳）。 */
function toPosix(path: string): string {
  return path.split('\\').join('/');
}

/** conf 内容（appendonly yes + everysec，独立 dir/dbfilename）。 */
export function redisConfContent(dataDir: string = REDIS_DEV_DATA_DIR): string {
  return [
    `# novel-agent 开发 Redis 配置（ops/redis-dev.conf，S1-INF-03 生成/维护）`,
    `# 绝不使用安装目录 redis.conf；本文件只服务于 127.0.0.1:6379 开发实例`,
    `port ${REDIS_DEV_PORT}`,
    `bind ${REDIS_DEV_HOST}`,
    `appendonly yes`,
    `appendfsync everysec`,
    `dir ${toPosix(dataDir)}`,
    `dbfilename ${REDIS_DEV_DBFILENAME}`,
    `save ""`,
    ``,
  ].join('\n');
}

/** 断言 Redis 二进制为 8.6.3（PATH 上的 3.0.504 是陷阱）。 */
export function assertRedisBinary(): void {
  let version = '';
  try {
    version = execFileSync(REDIS_CLI, ['--version'], { encoding: 'utf8' });
  } catch (error) {
    throw new Error(
      `无法执行锁定的 redis-cli：${REDIS_CLI}（${(error as Error).message}）——请核对 RedisGo 8.6.3 安装路径`,
    );
  }
  if (!version.includes(REDIS_EXPECTED_VERSION)) {
    throw new Error(
      `redis-cli 版本不符：期望 ${REDIS_EXPECTED_VERSION}，实际 "${version.trim()}"（PATH 上的 3.0.504 是陷阱，必须用绝对路径）`,
    );
  }
}

/** 幂等写 conf（内容不一致才重写，避免无谓改动）。 */
export function ensureRedisConf(): string {
  const content = redisConfContent();
  const current = existsSync(REDIS_CONF_PATH) ? readFileSync(REDIS_CONF_PATH, 'utf8') : null;
  if (current !== content) {
    writeFileSync(REDIS_CONF_PATH, content, 'utf8');
  }
  mkdirSync(REDIS_DEV_DATA_DIR, { recursive: true });
  return REDIS_CONF_PATH;
}

/** redis-cli 包装（INFO/GET/SET/DEL 等协议命令；不做连通性探测）。 */
export function redisCli(args: readonly string[]): string {
  return execFileSync(REDIS_CLI, ['-h', REDIS_DEV_HOST, '-p', String(REDIS_DEV_PORT), ...args], {
    encoding: 'utf8',
  }).trim();
}

/**
 * TCP 连通性探测（毫秒级；**不启动子进程**）。
 * Redis 已监听时不发任何命令，只确认端口可连。
 */
export async function probeRedis(timeoutMs = 500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: REDIS_DEV_HOST, port: REDIS_DEV_PORT });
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

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 读取 pidfile 并校验进程确为本项目启动的 redis-server（防误杀）。 */
export function readOwnRedisPid(): number | null {
  if (!existsSync(REDIS_PID_PATH)) return null;
  const raw = readFileSync(REDIS_PID_PATH, 'utf8').trim();
  const pid = Number.parseInt(raw, 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
    });
    if (!out.toLowerCase().includes('redis-server.exe')) return null;
  } catch {
    return null;
  }
  return pid;
}

/** 启动开发实例（detached；返回 PID）。已在运行则直接返回现有 PID。 */
export async function ensureRedisRunning(): Promise<{ pid: number; started: boolean }> {
  assertRedisBinary();
  if (await probeRedis()) {
    const existing = readOwnRedisPid();
    if (existing !== null) return { pid: existing, started: false };
    throw new Error(
      `127.0.0.1:${REDIS_DEV_PORT} 上已有非本脚本管理的 Redis 实例；dev-up 可继续使用，但 AOF 冒烟/reindex 需要 ops 管理的实例（请先停掉它）`,
    );
  }
  ensureRedisConf();
  // cygwin 程序路径陷阱（2026-10-20 实测）：传 Windows 绝对路径会被拼成
  // /cygdrive/d/code/book/D:/code/book/ops/redis-dev.conf → 打不开。
  // 正确做法：cwd=仓库根 + 相对路径（与手工启动成功的写法一致）。
  const child = spawn(REDIS_SERVER, ['ops/redis-dev.conf'], {
    cwd: repoRoot,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  const pid = child.pid ?? -1;
  if (pid <= 0) throw new Error('redis-server 启动失败（未拿到 PID）');
  writeFileSync(REDIS_PID_PATH, String(pid), 'utf8');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await probeRedis()) return { pid, started: true };
    sleepSync(100);
  }
  throw new Error(`redis-server 已启动（PID ${pid}）但 10s 内端口未就绪`);
}

/** kill -9 本项目的开发实例（仅 pidfile 记录且 tasklist 校验过的进程）。 */
export function stopRedis(): { pid: number; killed: boolean } {
  const pid = readOwnRedisPid();
  if (pid === null) {
    return { pid: 0, killed: false };
  }
  process.kill(pid, 'SIGKILL');
  return { pid, killed: true };
}

/** INFO persistence 的 aof_enabled（AR-08：必须确认 AOF 真开着）。 */
export function redisAofEnabled(): boolean {
  return /aof_enabled:1/.test(redisCli(['INFO', 'persistence']));
}

/**
 * 等 Redis 真正停止监听（kill -9 后 cygwin 进程退出可能滞后，
 * 直接重启会撞上旧实例残留的端口）。
 */
export async function waitForRedisDown(timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeRedis())) return true;
    sleepSync(100);
  }
  return !(await probeRedis());
}
