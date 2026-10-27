/**
 * 运行时生命周期（S3-APP-01 的地基）：PG（随包 initdb 起停 **或** 附着已有实例）→ 起 Redis → 探活 → 反序停止。
 *
 * 三条硬约束（来自 ADR-21 / QA 纪律）：
 * 1. 随包模式只操作**调用方给的数据目录**（%LOCALAPPDATA%/novel-agent 或其临时替身），
 *    绝不引用系统 PG 的数据目录，也不注册 Windows 服务；
 *    附着模式（ADR-21 改向）只经 TCP 连用户的实例，**永不 `pg_ctl stop` 别人的 postmaster**
 *    ——数据目录归人家，本应用只有读写的份。
 * 2. 随包端口一律经 `planPorts()` 决定（默认 5432/6379，被占按阶梯降级，永不选 QA 预留的 5433/6380）；
 *    附着模式不占 PG 端口（用户实例已经在上面），Redis 仍走阶梯；
 * 3. 停止顺序与启动相反，且在 finally 里做，避免「起了一半」把端口和 AOF 目录留在现场。
 *
 * 依赖只有 Node 内置模块 + 随包二进制，故 Electron 主进程可直接引用（见 apps/desktop）。
 */
'use strict';

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  PORT_LADDER,
  QA_RESERVED_PORTS,
  dataDirs,
  firstLaunchPostgresConf,
  firstLaunchRedisConf,
  planPorts,
  toCygdrivePath,
} from './plan';
import { assertFreeSpaceForInit, freeBytesFromStatfs } from './startup-fault';
import {
  attachExternalPostgres,
  probeTcpOpen,
  type ExternalPgIdentity,
  type ExternalPgTarget,
} from './external-pg';

const execFileAsync = promisify(execFile);

export interface RuntimeLayout {
  /** 解包后的运行时根目录：`<root>/pg/{bin,lib,share}` 与 `<root>/redis/` */
  readonly runtimeRoot: string;
  /** 可变数据根：pgdata / redis / backups / logs */
  readonly dataRoot: string;
}

/** PG 从哪来：随包集群（initdb + pg_ctl）或本机已有实例（只连不停）。 */
export type PgSource = 'bundled' | 'external';

/** `startRuntime` 的 PG 来源选择；缺省是随包，保证既有调用方与测试语义不变。 */
export type PostgresSourceOption =
  | { readonly mode: 'bundled' }
  | { readonly mode: 'external'; readonly target: ExternalPgTarget };

export interface StartRuntimeOptions extends RuntimeLayout {
  /** 开发/测试替身：用已安装的 PG/Redis 取代随包目录（不改变数据目录纪律）。 */
  readonly pgRootOverride?: string;
  readonly redisRootOverride?: string;
  /**
   * PG 来源（ADR-21 改向）。附着模式下 `runtimeRoot` 里的 PG 只用来出 `psql.exe`
   * 跑自证与备份，不 initdb、不起停。
   */
  readonly postgres?: PostgresSourceOption;
  /** 端口探测注入点（默认真 bind 探测）。 */
  readonly probePort?: (port: number) => Promise<boolean>;
  readonly log?: (line: string) => void;
  /** initdb / 启动就绪的超时（毫秒）。 */
  readonly readyTimeoutMs?: number;
  /** 可用空间查询注入点（默认真 `fs.statfs`），让磁盘预检可确定性测试。 */
  readonly freeBytesAt?: (dir: string) => Promise<number>;
}

export interface RuntimeHandles {
  readonly pgSource: PgSource;
  readonly ports: Readonly<{ pg: number; redis: number }>;
  readonly degraded: readonly { readonly service: 'pg' | 'redis'; readonly from: number; readonly to: number }[];
  readonly initdbRan: boolean;
  readonly initdbMs: number | null;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly pgDataDir: string;
  readonly redisDataDir: string;
  /** 实际使用的 PG 根目录（随包或 override），供建库/迁移调用同源 psql。 */
  readonly pgRoot: string;
  readonly pgLogFile: string;
  /** 附着模式下目标实例的自证结果（库名/端口/数据目录/版本/扩展）；随包模式为 null。 */
  readonly externalIdentity: ExternalPgIdentity | null;
  /**
   * 反序停止。附着模式只停本应用起的 Redis，并**断言外部实例仍然可连**——
   * 「没把用户的库带走」要的是证据，不是「我们没调用 stop」这个声明。
   */
  stop(): Promise<void>;
}

function resolveBin(options: StartRuntimeOptions): { pgRoot: string; redisRoot: string } {
  return {
    pgRoot: options.pgRootOverride ?? join(options.runtimeRoot, 'pg'),
    redisRoot: options.redisRootOverride ?? join(options.runtimeRoot, 'redis'),
  };
}

/**
 * **全部异步**：Electron 主进程是单线程，同步 exec 会在首启 initdb（实测 ~18 s）期间
 * 把窗口与事件循环一起冻住（2026-10-23 打包态实测：首帧被拖到 19.9 s）。
 * 失败时把 stderr 尾部带进错误信息，便于定位「起不来」的原因。
 */
async function run(exe: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync(exe, [...args], {
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, ...env },
    });
    return stdout;
  } catch (error) {
    const err = error as { stderr?: string; message: string };
    const tail = typeof err.stderr === 'string' && err.stderr !== '' ? `｜${err.stderr.slice(-400)}` : '';
    throw new Error(`启动子进程失败：${err.message}${tail}`);
  }
}

/**
 * 起停 PostgreSQL 专用：**stdio 必须 ignore**。
 * `pg_ctl start` 拉起的 postmaster 会继承 stdout/stderr 管道，用 pipe 时调用方会等管道 EOF，
 * postmaster 不退出 → 挂到超时（packages/storage 的 PgProbe 踩过同一条，见其注释）。
 * 启动日志本来就走 `-l <file>`，不需要在这里读输出。
 */
async function runPgCtl(exe: string, args: readonly string[]): Promise<void> {
  // 用 spawn + stdio ignore：execFile 一律 pipe，而 postmaster 继承管道会让回调等 EOF，
  // 实测要等满 timeout（120 s）才返回，等于把「起 PG」拖成两分钟。
  await new Promise<void>((resolveDone, rejectDone) => {
    const child = spawn(exe, [...args], {
      stdio: 'ignore',
      env: { ...process.env, PGUSER: 'postgres' },
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      rejectDone(new Error(`pg_ctl 超时（${args.join(' ')}）`));
    }, 120_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectDone(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveDone();
      else rejectDone(new Error(`pg_ctl 退出码 ${String(code)}（${args.join(' ')}）`));
    });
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
  const freeBytesAt =
    options.freeBytesAt ?? (async (dir: string) => freeBytesFromStatfs(await statfs(dir)));
  const { pgRoot, redisRoot } = resolveBin(options);
  const dirs = dataDirs(options.dataRoot);
  const pgSource: PgSource = options.postgres?.mode === 'external' ? 'external' : 'bundled';
  const externalTarget = options.postgres?.mode === 'external' ? options.postgres.target : null;

  /**
   * ①「任一步失败不留半成品数据目录」的前提是**分得清是谁建的**：
   * 只回收本次运行新出现的目录，作者已有的目录与其中内容一律不碰（他可能把数据目录指到别处）。
   * 附着模式不建 `pgdata`——那个目录属于随包实例，留着会让下次切回随包时误判「已有库」。
   */
  const wantedDirs =
    pgSource === 'external'
      ? [dirs.redisData, dirs.backups, dirs.logs]
      : [dirs.pgData, dirs.redisData, dirs.backups, dirs.logs];
  const dataRootPreexisted = existsSync(options.dataRoot);
  const createdDirs = wantedDirs.filter((dir) => !existsSync(dir));
  for (const dir of wantedDirs) {
    mkdirSync(dir, { recursive: true });
  }

  const busy = new Set<number>();
  // 候选集合同样来自 PORT_LADDER（含 QA 预留口的占用探测），不另写一份端口清单。
  // 附着模式**不探 PG 阶梯**：本应用不会 bind 任何 PG 端口，探了反而把用户实例占用的端口
  // 记成「需要降级」，往首启向导里塞一条不存在的端口调整通知。
  const candidates = new Set<number>([
    ...(pgSource === 'external' ? [] : PORT_LADDER.pg),
    ...PORT_LADDER.redis,
    QA_RESERVED_PORTS.pg,
    QA_RESERVED_PORTS.redis,
  ]);
  for (const port of candidates) {
    if (!(await probe(port))) busy.add(port);
  }
  const portPlan = planPorts(busy);
  // 附着模式下 PG 端口归用户的实例，阶梯耗尽与它无关；只有 Redis 耗尽才该停在提示页。
  const blocked =
    pgSource === 'external' ? portPlan.blocked.filter((kind) => kind !== 'pg') : portPlan.blocked;
  if (blocked.length > 0) {
    throw new Error(`端口阶梯耗尽：${blocked.join('、')}（请释放端口后重试）`);
  }
  const pgPort = externalTarget === null ? portPlan.pg : externalTarget.port;

  const pgLogFile = join(dirs.logs, 'postgres.log');
  let initdbRan = false;
  let initdbMs: number | null = null;
  let redisChild: ChildProcess | null = null;
  let externalIdentity: ExternalPgIdentity | null = null;
  let externalDatabaseUrl = '';

  try {
    if (externalTarget === null) {
      // 1) 首次 initdb（已有 PG_VERSION 即复用数据目录；升级不清库）
      if (!existsSync(join(dirs.pgData, 'PG_VERSION'))) {
        // S3-APP-01 ④：磁盘不足要在 initdb 之前拦住——写满时 initdb 会留下半套目录，
        // 下一轮因 PG_VERSION 已存在而跳过初始化，变成「库里缺系统表」的更难解释的故障。
        assertFreeSpaceForInit({ dir: dirs.pgData, freeBytes: await freeBytesAt(dirs.pgData) });
        const startedAt = Date.now();
        await run(join(pgRoot, 'bin', 'initdb.exe'), [
          '-D',
          dirs.pgData,
          '-U',
          'postgres',
          '--auth=trust',
          '--encoding=UTF8',
          '--locale=C',
        ]);
        appendFileSync(join(dirs.pgData, 'postgresql.conf'), `\n${firstLaunchPostgresConf(pgPort)}\n`, 'utf8');
        initdbRan = true;
        initdbMs = Date.now() - startedAt;
        log(`initdb 完成：${String(initdbMs)}ms`);
      }

      // 2) PG：pg_ctl 子进程起停（不注册服务）
      await runPgCtl(join(pgRoot, 'bin', 'pg_ctl.exe'), ['-D', dirs.pgData, '-l', pgLogFile, '-w', 'start']);
      const ready = await run(join(pgRoot, 'bin', 'pg_isready.exe'), [
        '-h',
        '127.0.0.1',
        '-p',
        String(pgPort),
      ]);
      if (!/accepting connections/u.test(ready)) throw new Error(`pg_isready 未接受连接：${ready.trim()}`);
    } else {
      // 2') 附着：不 initdb、不起停，连上去并把「连到的确实是这个库」读回来。
      const attached = await attachExternalPostgres(externalTarget, {
        psqlPath: join(pgRoot, 'bin', 'psql.exe'),
      });
      externalIdentity = attached.identity;
      externalDatabaseUrl = attached.databaseUrl;
      log(
        `附着外部 PG：${externalTarget.host}:${String(pgPort)} / ${attached.identity.database}（PostgreSQL ${attached.identity.version}）`,
      );
    }

    // 3) Redis：conf 里的 dir 必须是 cygwin 可识别的 /cygdrive 形态
    const redisConf = join(dirs.redisData, 'redis.conf');
    writeFileSync(redisConf, `${firstLaunchRedisConf(portPlan.redis, toCygdrivePath(dirs.redisData))}\n`, 'utf8');
    redisChild = spawn(join(redisRoot, 'redis-server.exe'), [toCygdrivePath(redisConf)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitRedis(portPlan.redis, readyTimeoutMs);

    let stopPromise: Promise<void> | null = null;
    // 幂等且共享同一个 Promise：退出流程里 finish() 与 before-quit 可能同时喊停，
    // 若第二次立刻返回，调用方会以为「已停完」而 app.exit，把 pg_ctl stop 掐断（实测发生过）。
    const stop = (): Promise<void> => {
      stopPromise ??= (async () => {
        const failures: string[] = [];
        // 分步容错：Redis 停不掉绝不能成为「不去停止 PG」的理由——串行的 await 链一旦在前一步
        // 抛出，后一步就不会执行，实测会留下孤儿 postmaster（端口占用 + 数据目录被锁）。
        await shutdownRedis(portPlan.redis).catch((error: unknown) => {
          failures.push(`redis: ${(error as Error).message}`);
        });
        if (redisChild !== null && redisChild.exitCode === null) redisChild.kill();
        if (externalTarget !== null) {
          // 附着模式的收尾：**不发** pg_ctl。这里只把「外部实例还在不在」记成诊断信息——
          // 它不归本应用管，停了它也不是本应用的错，抛出来只会把退出流程变成一次误报。
          const stillUp = await probeTcpOpen(externalTarget.host, pgPort, 2_000);
          log(
            stillUp
              ? `收尾：跳过 pg_ctl stop，附着实例 ${externalTarget.host}:${String(pgPort)} 仍在运行`
              : `收尾：跳过 pg_ctl stop，但附着实例 ${externalTarget.host}:${String(pgPort)} 已不可达（非本应用所停）`,
          );
          if (failures.length > 0) log(`停止过程走了降级路径：${failures.join(' ｜ ')}`);
          return;
        }
        const stopArgs = (mode: string): string[] => ['-D', dirs.pgData, '-m', mode, '-w', 'stop'];
        try {
          await runPgCtl(join(pgRoot, 'bin', 'pg_ctl.exe'), stopArgs('fast'));
        } catch (fastError) {
          failures.push(`pg-fast: ${(fastError as Error).message}`);
          await runPgCtl(join(pgRoot, 'bin', 'pg_ctl.exe'), stopArgs('immediate')).catch((immediateError: unknown) => {
            failures.push(`pg-immediate: ${(immediateError as Error).message}`);
          });
        }
        // 最终校验而不是「调用了就算停过」：ADR-15 的「退出无残留」要的是端口真的释放。
        if (!(await probe(pgPort))) {
          throw new Error(
            `pg_ctl stop 之后端口 ${String(pgPort)} 仍被占用，postmaster 未退出${failures.length === 0 ? '' : `（${failures.join(' ｜ ')}）`}`,
          );
        }
        if (failures.length > 0) log(`停止过程走了降级路径：${failures.join(' ｜ ')}`);
      })();
      return stopPromise;
    };

    return {
      pgSource,
      ports: { pg: pgPort, redis: portPlan.redis },
      degraded: pgSource === 'external' ? portPlan.degraded.filter((item) => item.service === 'redis') : portPlan.degraded,
      initdbRan,
      initdbMs,
      databaseUrl:
        externalTarget === null
          ? `postgres://postgres@127.0.0.1:${String(pgPort)}/novel_agent`
          : externalDatabaseUrl,
      redisUrl: `redis://127.0.0.1:${String(portPlan.redis)}/0`,
      // 附着模式下这里放**远端**的数据目录（只供展示与备份定位）；本应用不往里写，也不据它判回收。
      pgDataDir: pgSource === 'external' ? (externalIdentity?.dataDirectory ?? '') : dirs.pgData,
      redisDataDir: dirs.redisData,
      pgRoot,
      pgLogFile,
      externalIdentity,
      stop,
    };
  } catch (error) {
    // 起了一半必须反序回滚：Redis → PG；PG 停不下来也要把原因带出去。
    await shutdownRedis(portPlan.redis).catch(() => undefined);
    if (redisChild !== null && redisChild.exitCode === null) redisChild.kill();
    if (externalTarget === null) {
      try {
        await runPgCtl(join(pgRoot, 'bin', 'pg_ctl.exe'), ['-D', dirs.pgData, '-m', 'immediate', '-w', 'stop']);
      } catch {
        /* 首次 initdb 失败等场景 PG 本就没起，忽略停止错误 */
      }
    }
    const logTail = existsSync(pgLogFile) ? readFileSync(pgLogFile, 'utf8').split('\n').slice(-5).join(' / ') : '';
    // ①：本轮没跑成 initdb 就失败 → 回收本次新建的目录，不留半成品。
    // initdb 已成功（PG_VERSION 有效）时**绝不清**：那是可复用的库，清掉等于删作者的档。
    if (!initdbRan) {
      try {
        if (dataRootPreexisted) {
          for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
        } else {
          rmSync(options.dataRoot, { recursive: true, force: true });
        }
      } catch (cleanupError) {
        log(`清理半成品数据目录失败：${(cleanupError as Error).message}`);
      }
    }
    throw Object.assign(
      // 错误码必须透传：故障页按 code 分「连不上/没库/密码错/二进制坏了」，
      // 重新 new Error 会把码丢掉，界面就只剩「未知故障 + 通用文案」（实测踩过）。
      new Error(
        `运行时启动失败：${(error as Error).message}${logTail === '' ? '' : `｜postgres.log: ${logTail}`}`,
      ),
      { code: (error as { code?: string }).code ?? 'E_RUNTIME_START_FAILED' },
    );
  }
}

/**
 * 确保业务库存在（首次启动建库）。用同源 `psql.exe`，不依赖外部客户端。
 * 库名只允许小写字母/数字/下划线（不拼未知输入）；返回 true 表示本次新建。
 */
export async function ensureDatabase(options: {
  readonly pgRoot: string;
  readonly port: number;
  readonly name: string;
}): Promise<boolean> {
  if (!/^[a-z_][a-z0-9_]*$/u.test(options.name)) {
    throw new Error(`非法库名：${options.name}`);
  }
  const psql = join(options.pgRoot, 'bin', 'psql.exe');
  const found = await run(psql, [
    '-h',
    '127.0.0.1',
    '-p',
    String(options.port),
    '-U',
    'postgres',
    '-d',
    'postgres',
    '-tAc',
    `SELECT 1 FROM pg_database WHERE datname = '${options.name}'`,
  ]);
  if (found.trim() === '1') return false;
  await run(psql, [
    '-h',
    '127.0.0.1',
    '-p',
    String(options.port),
    '-U',
    'postgres',
    '-d',
    'postgres',
    '-c',
    `CREATE DATABASE ${options.name}`,
  ]);
  return true;
}
