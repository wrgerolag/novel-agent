/**
 * 随包运行时生命周期（S3-APP-01 的地基）：首启 initdb → 起 PG → 起 Redis → 探活 → 反序停止。
 *
 * 三条硬约束（来自 ADR-21 / QA 纪律）：
 * 1. 只操作**调用方给的数据目录**（%LOCALAPPDATA%/novel-agent 或其临时替身），
 *    绝不引用系统 PG 的数据目录，也不注册 Windows 服务；
 * 2. 端口一律经 `planPorts()` 决定（默认 5432/6379，被占按阶梯降级，永不选 QA 预留的 5433/6380）；
 * 3. 停止顺序与启动相反，且在 finally 里做，避免「起了一半」把端口和 AOF 目录留在现场。
 *
 * 依赖只有 Node 内置模块 + 随包二进制，故 Electron 主进程可直接引用（见 apps/desktop）。
 */
'use strict';

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';

import {
  PORT_LADDER,
  QA_RESERVED_PORTS,
  dataDirs,
  firstLaunchPostgresConf,
  firstLaunchRedisConf,
  planPorts,
  toCygdrivePath,
} from './plan';

export interface RuntimeLayout {
  /** 解包后的运行时根目录：`<root>/pg/{bin,lib,share}` 与 `<root>/redis/` */
  readonly runtimeRoot: string;
  /** 可变数据根：pgdata / redis / backups / logs */
  readonly dataRoot: string;
}

export interface StartRuntimeOptions extends RuntimeLayout {
  /** 开发/测试替身：用已安装的 PG/Redis 取代随包目录（不改变数据目录纪律）。 */
  readonly pgRootOverride?: string;
  readonly redisRootOverride?: string;
  /** 端口探测注入点（默认真 bind 探测）。 */
  readonly probePort?: (port: number) => Promise<boolean>;
  readonly log?: (line: string) => void;
  /** initdb / 启动就绪的超时（毫秒）。 */
  readonly readyTimeoutMs?: number;
}

export interface RuntimeHandles {
  readonly ports: Readonly<{ pg: number; redis: number }>;
  readonly degraded: readonly { readonly service: 'pg' | 'redis'; readonly from: number; readonly to: number }[];
  readonly initdbRan: boolean;
  readonly initdbMs: number | null;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly pgDataDir: string;
  readonly redisDataDir: string;
  readonly pgLogFile: string;
  stop(): Promise<void>;
}

function resolveBin(options: StartRuntimeOptions): { pgRoot: string; redisRoot: string } {
  return {
    pgRoot: options.pgRootOverride ?? join(options.runtimeRoot, 'pg'),
    redisRoot: options.redisRootOverride ?? join(options.runtimeRoot, 'redis'),
  };
}

function runBlocking(exe: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync(exe, [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180_000,
    env: { ...process.env, ...env },
  });
}

/**
 * 起停 PostgreSQL 专用：**stdio 必须 ignore**。
 * `pg_ctl start` 拉起的 postmaster 会继承 stdout/stderr 管道，用 pipe 时 execFileSync 会等管道 EOF，
 * postmaster 不退出 → 调用方挂到超时（packages/storage 的 PgProbe 踩过同一条，见其注释）。
 * 启动日志本来就走 `-l <file>`，不需要在这里读输出。
 */
function runPgCtl(exe: string, args: readonly string[]): void {
  execFileSync(exe, [...args], {
    stdio: 'ignore',
    timeout: 120_000,
    env: { ...process.env, PGUSER: 'postgres' },
  });
}

/** 能独占 bind 即视为空闲（不连接任何服务、不读写数据）。 */
export function probePortFree(port: number): Promise<boolean> {
  return new Promise((resolveFree) => {
    const server = createServer();
    server.once('error', () => resolveFree(false));
    server.once('listening', () => {
      server.close(() => resolveFree(true));
    });
    server.listen({ port, host: '127.0.0.1', exclusive: true });
  });
}

async function waitRedis(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolvePing) => {
      const socket = connect({ host: '127.0.0.1', port });
      let buffer = '';
      const finish = (value: boolean): void => {
        socket.destroy();
        resolvePing(value);
      };
      socket.setTimeout(1_000, () => finish(false));
      socket.once('connect', () => socket.write('*1\r\n$4\r\nPING\r\n'));
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('PONG')) return finish(true);
        if (buffer.includes('NOAUTH') || buffer.includes('ERR')) {
          lastError = buffer.slice(0, 80);
          return finish(false);
        }
        return undefined;
      });
      socket.once('error', (error) => {
        lastError = error.message;
        finish(false);
      });
    });
    if (ok) return;
    await new Promise((sleep) => setTimeout(sleep, 200));
  }
  throw new Error(`Redis 在 ${String(timeoutMs)}ms 内未就绪${lastError === '' ? '' : `（${lastError}）`}`);
}

async function shutdownRedis(port: number): Promise<void> {
  await new Promise<void>((resolveShutdown) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(1_000, () => {
      socket.destroy();
      resolveShutdown();
    });
    socket.once('connect', () => socket.write('*2\r\n$8\r\nSHUTDOWN\r\n$6\r\nNOSAVE\r\n'));
    socket.once('data', () => {
      socket.destroy();
      resolveShutdown();
    });
    socket.once('error', () => resolveShutdown());
    socket.once('close', () => resolveShutdown());
  });
}

export async function startRuntime(options: StartRuntimeOptions): Promise<RuntimeHandles> {
  const log = options.log ?? (() => undefined);
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
  const probe = options.probePort ?? probePortFree;
  const { pgRoot, redisRoot } = resolveBin(options);
  const dirs = dataDirs(options.dataRoot);

  for (const dir of [dirs.pgData, dirs.redisData, dirs.backups, dirs.logs]) {
    mkdirSync(dir, { recursive: true });
  }

  const busy = new Set<number>();
  // 候选集合同样来自 PORT_LADDER（含 QA 预留口的占用探测），不另写一份端口清单。
  const candidates = new Set<number>([
    ...PORT_LADDER.pg,
    ...PORT_LADDER.redis,
    QA_RESERVED_PORTS.pg,
    QA_RESERVED_PORTS.redis,
  ]);
  for (const port of candidates) {
    if (!(await probe(port))) busy.add(port);
  }
  const portPlan = planPorts(busy);
  if (portPlan.blocked.length > 0) {
    throw new Error(`端口阶梯耗尽：${portPlan.blocked.join('、')}（请释放端口后重试）`);
  }

  const pgLogFile = join(dirs.logs, 'postgres.log');
  let initdbRan = false;
  let initdbMs: number | null = null;
  let redisChild: ChildProcess | null = null;

  try {
    // 1) 首次 initdb（已有 PG_VERSION 即复用数据目录；升级不清库）
    if (!existsSync(join(dirs.pgData, 'PG_VERSION'))) {
      const startedAt = Date.now();
      runBlocking(join(pgRoot, 'bin', 'initdb.exe'), [
        '-D',
        dirs.pgData,
        '-U',
        'postgres',
        '--auth=trust',
        '--encoding=UTF8',
        '--locale=C',
      ]);
      appendFileSync(join(dirs.pgData, 'postgresql.conf'), `\n${firstLaunchPostgresConf(portPlan.pg)}\n`, 'utf8');
      initdbRan = true;
      initdbMs = Date.now() - startedAt;
      log(`initdb 完成：${String(initdbMs)}ms`);
    }

    // 2) PG：pg_ctl 子进程起停（不注册服务）
    runPgCtl(join(pgRoot, 'bin', 'pg_ctl.exe'), ['-D', dirs.pgData, '-l', pgLogFile, '-w', 'start']);
    const ready = runBlocking(join(pgRoot, 'bin', 'pg_isready.exe'), ['-h', '127.0.0.1', '-p', String(portPlan.pg)]);
    if (!/accepting connections/u.test(ready)) throw new Error(`pg_isready 未接受连接：${ready.trim()}`);

    // 3) Redis：conf 里的 dir 必须是 cygwin 可识别的 /cygdrive 形态
    const redisConf = join(dirs.redisData, 'redis.conf');
    writeFileSync(redisConf, `${firstLaunchRedisConf(portPlan.redis, toCygdrivePath(dirs.redisData))}\n`, 'utf8');
    redisChild = spawn(join(redisRoot, 'redis-server.exe'), [toCygdrivePath(redisConf)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitRedis(portPlan.redis, readyTimeoutMs);

    let stopped = false;
    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      await shutdownRedis(portPlan.redis);
      if (redisChild !== null && redisChild.exitCode === null) redisChild.kill();
      runPgCtl(join(pgRoot, 'bin', 'pg_ctl.exe'), ['-D', dirs.pgData, '-m', 'fast', '-w', 'stop']);
    };

    return {
      ports: { pg: portPlan.pg, redis: portPlan.redis },
      degraded: portPlan.degraded,
      initdbRan,
      initdbMs,
      databaseUrl: `postgres://postgres@127.0.0.1:${String(portPlan.pg)}/novel_agent`,
      redisUrl: `redis://127.0.0.1:${String(portPlan.redis)}/0`,
      pgDataDir: dirs.pgData,
      redisDataDir: dirs.redisData,
      pgLogFile,
      stop,
    };
  } catch (error) {
    // 起了一半必须反序回滚：Redis → PG；PG 停不下来也要把原因带出去。
    await shutdownRedis(portPlan.redis).catch(() => undefined);
    if (redisChild !== null && redisChild.exitCode === null) redisChild.kill();
    try {
      runPgCtl(join(pgRoot, 'bin', 'pg_ctl.exe'), ['-D', dirs.pgData, '-m', 'immediate', '-w', 'stop']);
    } catch {
      /* 首次 initdb 失败等场景 PG 本就没起，忽略停止错误 */
    }
    const logTail = existsSync(pgLogFile) ? readFileSync(pgLogFile, 'utf8').split('\n').slice(-5).join(' / ') : '';
    throw new Error(
      `运行时启动失败：${(error as Error).message}${logTail === '' ? '' : `｜postgres.log: ${logTail}`}`,
    );
  }
}
