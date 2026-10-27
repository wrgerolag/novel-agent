/**
 * S3-INF-01 随包可行性预检（架构 ADR-21 路径 A / FR-21 前置）。
 *
 * 本机可测的五项，逐项给数据、不给推测：
 * - `--mode=bundle`：随包 PG + Redis 二进制清单与体积合计（`@novel/desktop-runtime` 的纯计划 + 真实 fs）；
 * - `--mode=native`：生产依赖闭包里有无需编译的原生模块（`.node` 产物 / install 脚本）；
 * - `--mode=initdb`：首次 initdb 计时（目标 30–60s，>90s 视为阻塞）；只初始化，不启动 postmaster；
 * - `--mode=ports`：默认端口 5432/6379 的实时占用与随包实例的降级方案；
 * - `--mode=portable`：把清单子集拷进一次性目录，真起真停（PG 用 `pg_ctl` + 建三扩展；Redis 用生成的 conf）。
 *
 * 打包后才能测的（安装包体积、冷启动、常驻内存、safeStorage、自动更新、干净机器 Redis）
 * 不在这里假装完成，见 `docs/S3-INF-01-随包可行性验证-v1.md` 的「未测项」。
 *
 * 纪律：一切写入只发生在 `%TEMP%` 下新建的一次性目录；绝不碰 5432 用户服务与 5433 测试集群，
 * 起的临时实例也只能用 `sparePort()` 给的备用端口（永不抢默认端口）。白名单约束由
 * `packages/storage/src/probes/guard.test.ts` 守住。
 */
'use strict';

import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PORTS,
  PG_BUNDLE_BINS,
  PG_BUNDLE_DLLS,
  PORT_LADDER,
  QA_RESERVED_PORTS,
  REDIS_BUNDLE_BINS,
  REDIS_BUNDLE_DLLS,
  dataDirs,
  firstLaunchPostgresConf,
  firstLaunchRedisConf,
  planBundle,
  planPorts,
  portNotice,
  sparePort,
  toCygdrivePath,
  type BundlePlan,
} from '@novel/desktop-runtime';
import { REDIS_863_DIR } from './lib/redis-dev';
import { isBinaryUnusable, withSterilePath } from './lib/sterile-env';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PG_ROOT = process.env.NOVEL_PG_ROOT ?? 'C:/Program Files/PostgreSQL/16';
const INITDB = `${PG_ROOT}/bin/initdb.exe`;
const require_ = createRequire(join(ROOT, 'package.json'));

export interface NativeModuleReport {
  readonly packages: number;
  readonly withNodeFiles: readonly string[];
  readonly withInstallScript: readonly string[];
  readonly unresolved: readonly string[];
}

/**
 * pnpm 调用方式：`npm_execpath` 在有些安装里指向 pnpm.exe（原生可执行），
 * 只有指向 JS 入口时才用当前 node 直接跑；否则交给 shell 解析 PATH 上的 pnpm.cmd
 * （Node ≥20 直接 spawn .cmd 会 EINVAL，所以必须 shell:true）。
 */
function pnpmInvocation(): { exe: string; argsPrefix: readonly string[]; shell: boolean } {
  const execpath = process.env.npm_execpath ?? '';
  if (/\.(c|m)?js$/u.test(execpath) && existsSync(execpath)) {
    return { exe: process.execPath, argsPrefix: [execpath], shell: false };
  }
  return { exe: 'pnpm', argsPrefix: [], shell: true };
}

/** 生产依赖闭包（`pnpm ls --prod` 的 JSON，含 workspace 包与其传递依赖）。 */
export function productionPackages(): string[] {
  const invocation = pnpmInvocation();
  const stdout = execFileSync(
    invocation.exe,
    [...invocation.argsPrefix, 'ls', '--prod', '--depth=Infinity', '--json'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      shell: invocation.shell,
    },
  );
  const names = new Set<string>();
  const walk = (node: Record<string, unknown> | undefined): void => {
    for (const [name, value] of Object.entries(node ?? {})) {
      names.add(name);
      walk((value as { dependencies?: Record<string, unknown> } | undefined)?.dependencies);
    }
  };
  for (const entry of JSON.parse(stdout) as unknown[]) {
    walk((entry as { dependencies?: Record<string, unknown> }).dependencies);
  }
  return [...names].sort();
}

/** 包目录内的 `.node` 原生产物（深度限制只为不被嵌套 node_modules 拖死）。 */
function findNodeFiles(dir: string): string[] {
  const out: string[] = [];
  const stack: { path: string; depth: number }[] = [{ path: dir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop() as { path: string; depth: number };
    let items;
    try {
      items = readdirSync(current.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      const full = join(current.path, item.name);
      if (item.isFile() && item.name.endsWith('.node')) out.push(full);
      else if (item.isDirectory() && current.depth < 4) stack.push({ path: full, depth: current.depth + 1 });
    }
  }
  return out;
}

/** 逐个解析生产包目录，检查 .node 产物与 install 脚本（需要编译 = S3-INF-01 ② 的阻塞条件）。 */
export function auditNativeModules(names: readonly string[]): NativeModuleReport {
  const withNodeFiles: string[] = [];
  const withInstallScript: string[] = [];
  const unresolved: string[] = [];

  for (const name of names) {
    const manifestPath = resolvePackageManifest(name);
    if (manifestPath === null) {
      unresolved.push(name);
      continue;
    }
    let manifest: { scripts?: Record<string, string> };
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { scripts?: Record<string, string> };
    } catch {
      unresolved.push(name);
      continue;
    }
    const scripts = manifest.scripts ?? {};
    if (['install', 'preinstall', 'postinstall'].some((key) => typeof scripts[key] === 'string')) {
      withInstallScript.push(name);
    }
    if (findNodeFiles(dirname(manifestPath)).length > 0) withNodeFiles.push(name);
  }

  return { packages: names.length, withNodeFiles, withInstallScript, unresolved };
}

/** 用 Node 自己的解析规则定位包目录，避免手写 pnpm 布局假设（真实目录会随安装方式变）。 */
function resolvePackageManifest(name: string): string | null {
  for (const specifier of [`${name}/package.json`, name]) {
    try {
      const resolved = require_.resolve(specifier);
      if (specifier.endsWith('package.json')) return resolved;
      // 主入口解析成功但 package.json 被 exports 屏蔽时，退回同目录向上找。
      let dir = dirname(resolved);
      for (let up = 0; up < 6; up += 1) {
        const candidate = join(dir, 'package.json');
        if (existsSync(candidate)) return candidate;
        dir = dirname(dir);
      }
    } catch {
      /* 换下一个 specifier */
    }
  }
  return null;
}

/** 端口占用探测：能独占 bind 即视为空闲（不连接任何服务、不读写数据）。 */
export function probePort(port: number): Promise<boolean> {
  return new Promise((resolveFree) => {
    const server = createServer();
    server.once('error', () => resolveFree(false));
    server.once('listening', () => {
      server.close(() => resolveFree(true));
    });
    server.listen({ port, host: '127.0.0.1', exclusive: true });
  });
}

export interface InitdbTiming {
  readonly seconds: number;
  readonly pgVersion: string;
  readonly cleaned: boolean;
}

/** 只初始化、不启动 postmaster；一次性目录用完即删。 */
export async function measureInitdb(): Promise<InitdbTiming> {
  if (!existsSync(INITDB)) {
    throw new Error(`找不到 initdb：${INITDB}（可用 NOVEL_PG_ROOT 指定 PG 根目录）`);
  }
  const parent = await mkdtemp(join(tmpdir(), 'novel-desktop-preflight-'));
  const dataDir = join(parent, 'pgdata');
  const startedAt = Date.now();
  execFileSync(INITDB, ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
    stdio: 'ignore',
    timeout: 300_000,
  });
  const seconds = (Date.now() - startedAt) / 1000;
  const versionFile = join(dataDir, 'PG_VERSION');
  const pgVersion = existsSync(versionFile) ? readFileSync(versionFile, 'utf8').trim() : 'unknown';
  rmSync(parent, { recursive: true, force: true });
  return { seconds, pgVersion, cleaned: !existsSync(parent) };
}

function fileBytes(absolutePath: string): number | null {
  try {
    return statSync(absolutePath).size;
  } catch {
    return null;
  }
}

function dirBytes(absolutePath: string): number | null {
  if (!existsSync(absolutePath)) return null;
  let total = 0;
  const stack = [absolutePath];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, item.name);
      if (item.isDirectory()) stack.push(full);
      else total += fileBytes(full) ?? 0;
    }
  }
  return total;
}

export function buildBundlePlan(): BundlePlan {
  return planBundle({
    pgRoot: PG_ROOT,
    redisRoot: REDIS_863_DIR,
    fileSize: fileBytes,
    dirSize: dirBytes,
  });
}

export interface PortableResult {
  readonly copiedBytes: number;
  readonly port: number;
  readonly started: boolean;
  readonly version: string;
  readonly extensions: readonly { readonly name: string; readonly ok: boolean; readonly error?: string }[];
  readonly stoppedAndCleaned: boolean;
  /** 每个随包 exe 在「PATH 只剩系统目录」下的自转结果；空数组表示没走到这一步就失败了。 */
  readonly selfCheck?: readonly { readonly exe: string; readonly ok: boolean; readonly note: string }[];
  readonly failure?: string;
}

/**
 * ③ 的实质验证：把 bundle 清单拷到独立目录，用 `pg_ctl` 子进程（不注册 Windows 服务）
 * 起来、建扩展、再停掉删除——一次性目录，绝不碰 5432/5433。
 *
 * 这一步回答的是「清单删对了没有」：postgres.exe 找不找得到 lib 里的 DLL、
 * CREATE EXTENSION 找不找得到 share/extension/*.control，只有真跑一次才算数。
 */
export async function verifyPortableBundle(): Promise<PortableResult> {
  const root = await mkdtemp(join(tmpdir(), 'novel-portable-pg-'));
  const dst = (rel: string): string => join(root, rel);
  const dataDir = dst('data');
  const logFile = dst('pg.log');
  let started = false;
  let port = 0;

  // 全程用「干净 PATH」跑：本机装了 PostgreSQL 时，PATH 里有它的 bin，随包 exe 会借到
  // libpq/ICU 等 DLL 而假装自足——用户双击快捷方式时没有那条 PATH，包就当场散架。
  const pgCtl = (args: readonly string[], stdio: 'ignore' | 'pipe' = 'pipe'): void => {
    execFileSync(dst('bin/pg_ctl.exe'), args, {
      encoding: 'utf8',
      stdio: stdio === 'ignore' ? 'ignore' : ['ignore', 'pipe', 'pipe'],
      timeout: 90_000,
      env: withSterilePath({ ...process.env, PGUSER: 'postgres' }),
    });
  };

  const psql = (sql: string): string =>
    execFileSync(dst('bin/psql.exe'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-tAc', sql], {
      encoding: 'utf8',
      timeout: 60_000,
      env: withSterilePath({ ...process.env, PGUSER: 'postgres', PGPASSWORD: '' }),
    }).trim();

  try {
    mkdirSync(dst('bin'), { recursive: true });
    for (const bin of PG_BUNDLE_BINS) cpSync(`${PG_ROOT}/bin/${bin}`, dst(`bin/${bin}`));
    // exe 与它依赖的 DLL 同级放置（Windows 的搜索顺序是 exe 目录优先），只拷 exe 等于装了跑不起来
    for (const dll of PG_BUNDLE_DLLS) cpSync(`${PG_ROOT}/bin/${dll}`, dst(`bin/${dll}`));
    for (const dir of ['lib', 'share']) cpSync(`${PG_ROOT}/${dir}`, dst(dir), { recursive: true });
    let copiedBytes = 0;
    const sizeOf = (p: string): void => {
      for (const item of readdirSync(p, { withFileTypes: true })) {
        const full = join(p, item.name);
        if (item.isDirectory()) sizeOf(full);
        else copiedBytes += statSync(full).size;
      }
    };
    sizeOf(root);

    // 逐个二进制在干净 PATH 下自转一次。缺依赖 DLL 时 Windows **不写 stderr**，
    // 只有退出码 0xC0000135，所以必须主动探——等真去起库或附着外部实例时才失败，
    // 现场看到的就是一句误导性的「连接数据库失败」。
    const selfCheck: readonly { exe: string; ok: boolean; note: string }[] = PG_BUNDLE_BINS.map((bin) => {
      try {
        const out = execFileSync(dst(`bin/${bin}`), ['--version'], {
          encoding: 'utf8',
          timeout: 20_000,
          env: withSterilePath(),
        }).trim();
        return { exe: bin, ok: true, note: out.slice(0, 40) };
      } catch (error) {
        const err = error as { code?: string | number; stderr?: string };
        const codeText = typeof err.code === 'number' ? `0x${err.code.toString(16).toUpperCase()}` : String(err.code);
        return {
          exe: bin,
          ok: false,
          note: isBinaryUnusable(error) ? `缺依赖 DLL（退出码 ${codeText}）` : `退出码 ${codeText}｜${(err.stderr ?? '').slice(0, 80)}`,
        };
      }
    });
    const unusable = selfCheck.filter((item) => !item.ok).map((item) => `${item.exe}（${item.note}）`);
    if (unusable.length > 0) throw new Error(`随包二进制在干净 PATH 下跑不起来：${unusable.join('、')}`);

    // 一次性实例永远不占默认端口（5432/6379），也不占 QA 预留（5433/6380）：见 sparePort 的注释。
    const busy = new Set<number>();
    for (const candidate of new Set([...PORT_LADDER.pg, QA_RESERVED_PORTS.pg])) {
      if (!(await probePort(candidate))) busy.add(candidate);
    }
    const spare = sparePort('pg', busy);
    if (spare === null) throw new Error(`PG 备用端口耗尽（已占用 ${[...busy].join('、')}）`);
    port = spare;

    execFileSync(dst('bin/initdb.exe'), ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
      stdio: 'ignore',
      timeout: 300_000,
      env: withSterilePath(),
    });
    appendFileSync(join(dataDir, 'postgresql.conf'), `\n${firstLaunchPostgresConf(port)}\n`, 'utf8');
    pgCtl(['-D', dataDir, '-l', logFile, '-w', 'start'], 'ignore');
    started = true;
    const ready = execFileSync(dst('bin/pg_isready.exe'), ['-h', '127.0.0.1', '-p', String(port)], {
      encoding: 'utf8',
      timeout: 30_000,
      env: withSterilePath(),
    }).trim();
    if (!/accepting connections/u.test(ready)) throw new Error(`pg_isready 未接受连接：${ready}`);

    const version = psql('SELECT version()');
    const extensions: { name: string; ok: boolean; error?: string }[] = [];
    for (const name of ['pg_trgm', 'pgcrypto', 'vector']) {
      try {
        psql(`CREATE EXTENSION ${name}`);
        extensions.push({ name, ok: true });
      } catch (error) {
        extensions.push({ name, ok: false, error: (error as Error).message.split('\n').slice(-2).join(' / ') });
      }
    }

    pgCtl(['-D', dataDir, '-m', 'fast', '-w', 'stop'], 'ignore');
    started = false;
    rmSync(root, { recursive: true, force: true });
    return {
      copiedBytes,
      port,
      started: true,
      version: version.slice(0, 60),
      extensions,
      selfCheck,
      stoppedAndCleaned: !existsSync(root),
    };
  } catch (error) {
    if (started) {
      try {
        pgCtl(['-D', dataDir, '-m', 'immediate', 'stop'], 'ignore');
      } catch {
        /* 停不下来时保留目录供排查，但要把原因带进报告 */
      }
    }
    rmSync(root, { recursive: true, force: true });
    return {
      copiedBytes: 0,
      port,
      started: false,
      version: '',
      extensions: [],
      stoppedAndCleaned: !existsSync(root),
      failure: (error as Error).message,
    };
  }
}

export interface PortableRedisResult {
  readonly copiedBytes: number;
  readonly port: number;
  readonly booted: boolean;
  readonly ping: string;
  readonly appendonly: string;
  readonly aofEnabled: string;
  readonly stoppedAndCleaned: boolean;
  readonly failure?: string;
}

/** 等端口开始接受连接（Redis 无 pg_ctl -w，只能自己轮询）。 */
async function waitPortOpen(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolveOpen) => {
      const socket = connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolveOpen(true);
      });
      socket.once('error', () => resolveOpen(false));
      socket.setTimeout(1_000, () => {
        socket.destroy();
        resolveOpen(false);
      });
    });
    if (open) return true;
    await new Promise((sleep) => setTimeout(sleep, 250));
  }
  return false;
}

/**
 * ④ 的本机可测部分：把随包 Redis 子集（server + cli + cygwin 运行库）拷到独立目录，
 * 用 `firstLaunchRedisConf()` 生成的配置启动，验 AOF 开关与 PING，再关。
 * 「干净 Windows 机器上的 cygwin 行为」不在这里下结论（见报告未测项）。
 */
export async function verifyPortableRedis(): Promise<PortableRedisResult> {
  const root = await mkdtemp(join(tmpdir(), 'novel-portable-redis-'));
  const bin = join(root, 'bin');
  const dataDir = join(root, 'redis');
  const confPath = join(root, 'redis.conf');
  mkdirSync(bin, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const cliAt = (port: number, args: readonly string[]): string =>
    execFileSync(join(bin, 'redis-cli.exe'), ['-h', '127.0.0.1', '-p', String(port), ...args], {
      encoding: 'utf8',
      timeout: 20_000,
      env: withSterilePath(),
    }).trim();

  let redisPort = 0;
  let child: ReturnType<typeof spawn> | null = null;
  let booted = false;

  try {
    let copiedBytes = 0;
    for (const file of [...REDIS_BUNDLE_BINS, ...REDIS_BUNDLE_DLLS]) {
      const from = join(REDIS_863_DIR, file);
      if (!existsSync(from)) throw new Error(`随包清单缺件：${from}`);
      cpSync(from, join(bin, file));
      copiedBytes += statSync(from).size;
    }

    const busy = new Set<number>();
    for (const candidate of new Set([...PORT_LADDER.redis, QA_RESERVED_PORTS.redis])) {
      if (!(await probePort(candidate))) busy.add(candidate);
    }
    const spare = sparePort('redis', busy);
    if (spare === null) throw new Error(`Redis 备用端口耗尽（已占用 ${[...busy].join('、')}）`);
    redisPort = spare;

    writeFileSync(confPath, `${firstLaunchRedisConf(redisPort, toCygdrivePath(dataDir))}\n`, 'utf8');
    // cygwin 版 redis-server 只认 /cygdrive 形态的绝对路径（S3-INF-01 实测：传 C:\ 或 C:/ 会被当相对路径）
    const confArg = toCygdrivePath(confPath);
    // cygwin 版 redis-server 的失败原因只写在 stdout，必须落到文件里才拿得到（stdio 不能是 ignore）。
    const logPath = join(root, 'redis.log');
    const logFd = openSync(logPath, 'a');
    const tail = (): string =>
      existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).slice(-6).join(' / ') : '';
    let spawnError = '';
    child = spawn(join(bin, 'redis-server.exe'), [confArg], {
      stdio: ['ignore', logFd, logFd],
      detached: false,
      // 与 PG 同一口径：只靠同目录的 cygwin 运行库起来，不借开发机 PATH
      env: withSterilePath(),
    });
    child.once('error', (error) => {
      spawnError = error.message;
    });
    booted = await waitPortOpen(redisPort, 20_000);
    if (!booted) {
      throw new Error(
        `随包子集的 redis-server 未能在 20s 内监听端口（conf 参数：${confArg}）` +
          `${spawnError === '' ? '' : `｜spawn：${spawnError}`}｜redis.log: ${tail()}`,
      );
    }

    const ping = cliAt(redisPort, ['ping']);
    const appendonly = cliAt(redisPort, ['config', 'get', 'appendonly']);
    const info = cliAt(redisPort, ['info', 'persistence']);
    const aofEnabled = /aof_enabled:\d+/u.exec(info)?.[0] ?? 'aof_enabled:未知';

    try {
      cliAt(redisPort, ['shutdown', 'nosave']);
    } catch {
      /* shutdown 会让连接断开，非零退出属预期 */
    }
    if (child !== null && child.exitCode === null) child.kill();
    rmSync(root, { recursive: true, force: true });

    return {
      copiedBytes,
      port: redisPort,
      booted: true,
      ping,
      appendonly: appendonly.replace(/\s+/gu, ' '),
      aofEnabled,
      stoppedAndCleaned: !existsSync(root),
    };
  } catch (error) {
    if (child !== null && child.exitCode === null) child.kill();
    rmSync(root, { recursive: true, force: true });
    return {
      copiedBytes: 0,
      port: redisPort,
      booted,
      ping: '',
      appendonly: '',
      aofEnabled: '',
      stoppedAndCleaned: !existsSync(root),
      failure: (error as Error).message,
    };
  }
}

function gitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function toMb(bytes: number): number {
  return Number((bytes / 1e6).toFixed(1));
}

export async function collect(mode: string): Promise<Record<string, unknown>> {
  const report: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    pgRoot: PG_ROOT,
    redisRoot: REDIS_863_DIR,
    dataDirLayout: dataDirs('%LOCALAPPDATA%/novel-agent'),
  };

  if (mode === 'all' || mode === 'bundle') {
    const plan = buildBundlePlan();
    report.bundle = {
      totalMB: toMb(plan.totalBytes),
      pgMB: toMb(plan.pgBytes),
      redisMB: toMb(plan.redisBytes),
      missing: plan.missing,
      entries: plan.entries.map((entry) => ({ label: entry.label, mb: toMb(entry.bytes) })),
    };
  }

  if (mode === 'all' || mode === 'native') {
    const packages = productionPackages();
    const audit = auditNativeModules(packages);
    report.native = {
      ...audit,
      focus: ['pg', 'pg-pool', 'pg-protocol', 'ioredis', 'drizzle-orm', 'fastify'].filter((name) =>
        packages.includes(name),
      ),
      conclusion:
        audit.withNodeFiles.length === 0
          ? '生产依赖闭包内未发现 .node 原生产物'
          : `发现 ${String(audit.withNodeFiles.length)} 个含 .node 的生产包：${audit.withNodeFiles.join('、')}`,
    };
  }

  if (mode === 'all' || mode === 'ports') {
    const probed = [DEFAULT_PORTS.pg, QA_RESERVED_PORTS.pg, DEFAULT_PORTS.redis, QA_RESERVED_PORTS.redis];
    const busy: number[] = [];
    for (const port of probed) {
      if (!(await probePort(port))) busy.push(port);
    }
    const plan = planPorts(new Set(busy));
    report.ports = {
      probed,
      busy,
      plan,
      notice: portNotice(plan),
    };
  }

  if (mode === 'all' || mode === 'portable') {
    const portable = await verifyPortableBundle();
    report.portable = {
      ...portable,
      copiedMB: Number((portable.copiedBytes / 1e6).toFixed(1)),
      allExtensions: portable.extensions.length > 0 && portable.extensions.every((item) => item.ok),
      note: '一次性目录在 %TEMP%，起停都走 pg_ctl 子进程；未注册 Windows 服务，未触碰 5432/5433',
    };
    const redis = await verifyPortableRedis();
    report.portableRedis = {
      ...redis,
      copiedMB: Number((redis.copiedBytes / 1e6).toFixed(1)),
      aofOn: /aof_enabled:1/u.test(redis.aofEnabled) || redis.appendonly.includes('yes'),
      note: '随包 Redis 子集独立目录启动；干净机器上的 cygwin 行为仍需另测（见报告未测项）',
    };
  }

  if (mode === 'all' || mode === 'initdb') {
    const timing = await measureInitdb();
    report.initdb = {
      seconds: Number(timing.seconds.toFixed(1)),
      pgVersion: timing.pgVersion,
      cleaned: timing.cleaned,
      withinTarget: timing.seconds <= 60,
      verdict:
        timing.seconds > 90
          ? '阻塞（>90s，按 S3-INF-01 ③ 须上报并重估 S3-APP-01）'
          : timing.seconds > 60
            ? '超目标但未阻塞（>60s）'
            : '达标（≤60s，与 ADR-21 的 30–60s 预期同区间）',
    };
  }

  return report;
}

async function main(): Promise<void> {
  const mode = (process.argv.slice(2).find((arg) => arg.startsWith('--mode=')) ?? '--mode=all').slice(7);
  const report = await collect(mode);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const stamp = new Date().toISOString().slice(0, 10);
  writeFileSync(
    join(ROOT, 'bench', 'reports', `${stamp}-${gitSha()}-desktop-preflight.json`),
    json,
    'utf8',
  );
  console.log(json);
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('desktop-preflight.ts')) {
  await main();
}
