/**
 * 附着本机已有的 PostgreSQL（ADR-21 改向：桌面版优先复用已有实例，随包集群降为回落路径）。
 *
 * 触发改向的是数据本身：参考书重嵌产出的 5 万余条 `chunk_vec` 与数百 MB 的 HNSW 索引
 * 在用户自装的实例里（`127.0.0.1:5432/novel_agent`），而随包集群的 `pgdata` 要到首次启动
 * 才 `initdb` 出来——照原口径双击安装版，看到的是空库。
 *
 * 纪律（与 `supervisor` 硬约束①对偶）：附着模式**只连、只自证、绝不停止**。
 * 别人的 postmaster 不由本应用生杀；`stop()` 之后该实例必须仍可连接，这条是断言不是巧合。
 *
 * 实现只走随包 `psql.exe` 子进程：depcruise 规则⑤禁本包 import `pg` 驱动、规则⑥禁 import
 * 其他 workspace 包，故与 `ensureDatabase()` 同源。
 */
'use strict';

import { execFile } from 'node:child_process';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

import { WINDOWS_MISSING_DLL_EXIT_CODE } from './plan';

const execFileAsync = promisify(execFile);

/** 自证结果的字段分隔符（显式设给 psql，不用它的默认 `|`）。 */
const FIELD_SEP = '\t';

/** 迁移 0000 会 `CREATE EXTENSION IF NOT EXISTS` 这三个；目标实例至少要「装得上」。 */
export const REQUIRED_EXTENSIONS = Object.freeze(['vector', 'pg_trgm', 'pgcrypto'] as const);

export interface ExternalPgTarget {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly database: string;
  /** 只经 `PGPASSWORD` 传给子进程——进 argv 会被任务管理器与进程列表读到。 */
  readonly password?: string;
}

/** 连上之后自证「我连的确实是我要的那个库」，防止配置写错却静默连到别的实例。 */
export interface ExternalPgIdentity {
  readonly database: string;
  readonly serverPort: number;
  readonly dataDirectory: string;
  readonly version: string;
  /** 目标实例上**已安装**的必需扩展。 */
  readonly installedExtensions: readonly string[];
  /** 目标实例上**可安装**（有 control 文件）的必需扩展。 */
  readonly availableExtensions: readonly string[];
}

export interface ExternalPgAttachResult {
  readonly identity: ExternalPgIdentity;
  readonly databaseUrl: string;
}

/** 注入点：单测不碰网络与 psql。 */
export interface AttachExternalPgDeps {
  readonly psqlPath: string;
  readonly run?: (exe: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>;
  readonly tcpOpen?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly connectTimeoutMs?: number;
}

// 自证与扩展预检的 SQL 一律**纯 ASCII**：Windows 上 psql 按控制台代码页转码 argv，
// 中文（含注释里的中文文案）会以非法 UTF-8 字节到达服务器并报
// `无效的 "UTF8" 编码字节顺序`——本机实测过一次。面向用户的文案留在 TS 侧拼装。
const IDENTITY_SQL =
  "SELECT current_database(), inet_server_port(), current_setting('server_version'), coalesce(current_setting('data_directory', true), '')";

/**
 * 两个目录视图的列名不同（`pg_extension.extname` vs `pg_available_extensions.name`），
 * 传错列名会让预检「静默返回空」，看起来像缺扩展而不是查询写错——所以列名跟着表名走。
 */
function extensionSql(
  names: readonly string[],
  source: { readonly table: 'pg_extension'; readonly column: 'extname' } | { readonly table: 'pg_available_extensions'; readonly column: 'name' },
): string {
  const list = names.map((name) => `'${name}'`).join(', ');
  return `SELECT coalesce(string_agg(${source.column}, ','), '') FROM ${source.table} WHERE ${source.column} IN (${list})`;
}

/**
 * 校验用户可填的连接参数。
 *
 * 边界不是「防 SQL 注入」（走 execFile，无 shell），而是**参数注入**：以 `-` 开头的值会被
 * psql 当成选项（`-E`、`-c` 之类能改它的行为），换行会破坏 `-tA` 的单行解析，空值让 psql
 * 回落到环境变量默认（可能连到完全不同的库）。三条都在这里挡住。
 */
export function validateExternalPgTarget(target: ExternalPgTarget): ExternalPgTarget {
  const fail = (reason: string): never => {
    throw Object.assign(new Error(`数据库连接参数非法：${reason}`), { code: 'E_PG_TARGET' });
  };
  const host = target.host.trim();
  if (host === '') fail('主机为空');
  if (host.startsWith('-')) fail('主机不得以 - 开头');
  if (/[\s\r\n]/u.test(host)) fail('主机不得含空白或换行');

  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) {
    fail(`端口必须是 1–65535 的整数（当前 ${String(target.port)}）`);
  }

  const user = target.user.trim();
  if (user === '') fail('用户名为空');
  if (user.startsWith('-')) fail('用户名不得以 - 开头');
  if (/[\s\r\n]/u.test(user)) fail('用户名不得含空白或换行');

  const database = target.database.trim();
  if (database === '') fail('库名为空');
  if (database.startsWith('-')) fail('库名不得以 - 开头');
  if (/[\s\r\n]/u.test(database)) fail('库名不得含空白或换行');

  if (target.password !== undefined && /[\r\n]/u.test(target.password)) {
    fail('密码不得含换行');
  }

  // exactOptionalPropertyTypes：「没有密码」是属性缺席，不是 `password: undefined`。
  // 这条区分有意义——trust 认证的随包实例本来就不该带凭证段。
  return {
    host,
    port: target.port,
    user,
    database,
    ...(target.password === undefined ? {} : { password: target.password }),
  };
}

/**
 * 拼给服务子进程的 `DATABASE_URL`。
 *
 * 用户名/密码/库名一律 percent-encode：密码里的 `@`、`/`、`:` 不编码会让 URL 解析到错误的
 * host 或库，而这条 URL 是桌面版唯一的库地址来源（打包态没有 `.env`）。
 */
export function buildDatabaseUrl(target: ExternalPgTarget): string {
  const credential =
    target.password === undefined || target.password === ''
      ? encodeURIComponent(target.user)
      : `${encodeURIComponent(target.user)}:${encodeURIComponent(target.password)}`;
  return `postgres://${credential}@${target.host}:${String(target.port)}/${encodeURIComponent(target.database)}`;
}

function splitRow(stdout: string): string[] {
  const line = stdout.split('\n').find((row) => row.trim() !== '');
  if (line === undefined) throw Object.assign(new Error('数据库返回空结果'), { code: 'E_PG_PROBE' });
  return line.replace(/\r$/u, '').split(FIELD_SEP);
}

/** 把 psql 的 `-tA` 输出解析成身份四元组（纯函数，供单测直接喂样本）。 */
export function parseIdentityRow(line: string): {
  database: string;
  serverPort: number;
  version: string;
  dataDirectory: string;
} {
  const parts = splitRow(line);
  const [database, serverPort, version, dataDirectory] = [
    parts[0] ?? '',
    Number(parts[1]),
    parts[2] ?? '',
    parts[3] ?? '',
  ];
  if (database === '' || !Number.isInteger(serverPort)) {
    throw Object.assign(new Error(`无法解析数据库自证结果：${(parts[0] ?? '').slice(0, 40)}`), {
      code: 'E_PG_PROBE',
    });
  }
  return { database, serverPort, version, dataDirectory };
}

/**
 * 把 psql 的失败映射成带码错误。
 *
 * 「库不存在」和「密码错」单独成类：它们是「换个库名 / 重填密码」的问题，
 * 不是「数据库挂了」的问题，混进裸报错会让作者去重启服务。
 *
 * `E_PG_NO_BINARY` 也是单独一类，因为它既不是网络也不是凭证：
 * exe 根本没跑起来。Windows 上依赖 DLL 缺失只给退出码 `0xC0000135`、**stderr 全空**，
 * 若按普通连接失败上报，用户会去查密码与防火墙，而真正要修的是包里的二进制。
 */
export function classifyPsqlFailure(error: unknown): Error & { code: string } {
  const err = error as { stderr?: string; message?: string; code?: string | number; killed?: boolean };
  const stderr = typeof err.stderr === 'string' ? err.stderr : '';
  const tail = stderr === '' ? '' : `｜${stderr.slice(-300)}`;
  if (/does not exist/iu.test(stderr) && /database/iu.test(stderr)) {
    return Object.assign(new Error(`目标实例上不存在该库${tail}`), { code: 'E_PG_NO_DB' });
  }
  // 认 ASCII 关键字而不是整句英文：中文系统的 psql 会把消息本地化成
  // 「用户 "postgres" Password 验证失败」，再经 GBK→UTF8 解码只剩乱码，只有 `Password` 是稳的。
  if (/password authentication failed|no password supplied|fe_sendauth|\bPassword\b/iu.test(stderr)) {
    return Object.assign(new Error('数据库认证失败：用户名或密码不对（附着模式需要在设置里填一次库密码）'), {
      code: 'E_PG_AUTH',
    });
  }
  // 到点被强制结束且一个字都没吐：这是「psql 在等一个没人给的密码」的典型形态
  // （libpq 从控制台取密码，没有控制台就一直挂着；实测喂 stdin 也不解），其次才是实例卡住。
  if (err.killed === true) {
    return Object.assign(
      new Error(
        `psql 在 ${String(Math.round(ATTACH_PROBE_TIMEOUT_MS / 1000))} 秒内没有任何输出就被结束：` +
          '最常见的是它在等你没填的库密码（本机 PostgreSQL 一般要求密码），其次是实例卡住。' +
          '请在设置「桌面」分栏里填一次库密码再重试。',
      ),
      { code: 'E_PG_AUTH' },
    );
  }
  const exitCode = typeof err.code === 'number' ? err.code : undefined;
  if (
    err.code === 'ENOENT' ||
    exitCode === WINDOWS_MISSING_DLL_EXIT_CODE ||
    /error while loading shared libraries|couldn't be found|找不到指定的模块/iu.test(stderr)
  ) {
    return Object.assign(
      new Error(
        `自带命令行工具跑不起来（缺依赖运行库，退出码 ${
          exitCode === undefined ? String(err.code ?? '未知') : `0x${exitCode.toString(16).toUpperCase()}`
        }）${tail}`,
      ),
      { code: 'E_PG_NO_BINARY' },
    );
  }
  // stderr 为空时把退出码带进文案：`Command failed: …` 单独一句等于没信息量
  const codeSuffix = exitCode === undefined || stderr !== '' ? '' : `（退出码 0x${exitCode.toString(16).toUpperCase()}）`;
  return Object.assign(
    new Error(`连接外部 PostgreSQL 失败：${err.message ?? 'psql 退出码非 0'}${codeSuffix}${tail}`),
    { code: 'E_PG_CONNECT' },
  );
}

/**
 * 自证查询的超时。
 *
 * 实测本机一次成功自证是 **102 ms**，30s 只是把「psql 卡在密码提示上」变成半分钟的白等：
 * 缺密码时 libpq 读的是控制台而不是 stdin（实测 `input: ''` 与不管 stdin 都会挂到超时），
 * 所以这里用短超时把这种形态快速暴露出来，由 `classifyPsqlFailure` 说清最可能的原因。
 */
const ATTACH_PROBE_TIMEOUT_MS = 8_000;

function defaultRun(
  exe: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return execFileAsync(exe, [...args], {
    encoding: 'utf8',
    timeout: ATTACH_PROBE_TIMEOUT_MS,
    env,
    windowsHide: true,
  }).then(({ stdout }) => stdout, (error: unknown) => {
    throw classifyPsqlFailure(error);
  });
}

/** 端口上确实有东西在监听（区别于 `probePortFree()` 的「能独占 bind」）。 */
export function probeTcpOpen(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveOpen(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function splitNames(value: string): string[] {
  return value
    .replace(/\r$/u, '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
}

/**
 * 附着前检查：TCP 可达 → 连上并自证 → 库名与端口对得上 → 必需扩展装得上。
 *
 * 每一步都是**独立报错**，因为首启故障页要按类别给可恢复路径：
 * 「连不上」「连到了别的库」「没有 pgvector」是三件完全不同的事，合成一条
 * 「启动失败」等于让作者自己去猜。
 */
export async function attachExternalPostgres(
  rawTarget: ExternalPgTarget,
  deps: AttachExternalPgDeps,
  requiredExtensions: readonly string[] = REQUIRED_EXTENSIONS,
): Promise<ExternalPgAttachResult> {
  const target = validateExternalPgTarget(rawTarget);
  const run = deps.run ?? defaultRun;
  const tcpOpen = deps.tcpOpen ?? probeTcpOpen;
  const timeoutMs = deps.connectTimeoutMs ?? 3_000;

  if (!(await tcpOpen(target.host, target.port, timeoutMs))) {
    throw Object.assign(new Error(`外部 PostgreSQL 不可达：${target.host}:${String(target.port)}`), {
      code: 'E_PG_UNREACHABLE',
    });
  }

  const baseArgs = ['-h', target.host, '-p', String(target.port), '-U', target.user, '-d', target.database];
  // `-tA` 必须连写、SQL 必须走 `-c`：拆成 `-t A` 时 psql 把 A 当多余位置参数丢掉，
  // 而裸位置参数在 psql 里的含义是**库名**不是 SQL——SQL 就不见了（集成测试实测报
  // 「extra command-line argument ignored」）。与 `ensureDatabase()` 用 `-tAc` 同源。
  // `-P fieldsep=<tab>`：非对齐模式默认用 `|` 分隔，而 `data_directory` 是路径；
  // 上面已挡掉用户输入里的制表符，路径里的制表符 Windows 不允许，所以制表符是安全分隔符。
  const queryArgs = ['-tA', '-P', `fieldsep=${FIELD_SEP}`, '-v', 'ON_ERROR_STOP=1', '-c'];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // 显式把 psql 自己所在目录顶到 PATH 最前：不依赖调用方的 PATH。
    // 这条链路的旧形态是「本机装过 PG、PATH 里恰好有它的 bin，于是随包 psql 借到 DLL」——
    // 用户双击时 PATH 不带它，包就当场散架（见 `PG_BUNDLE_DLLS`）。
    PATH: `${dirname(deps.psqlPath)};${process.env.PATH ?? ''}`,
    ...(target.password === undefined ? {} : { PGPASSWORD: target.password }),
  };

  const identityRow = await run(deps.psqlPath, [...baseArgs, ...queryArgs, IDENTITY_SQL], env);
  const parsed = parseIdentityRow(identityRow);
  if (parsed.database !== target.database) {
    throw Object.assign(
      new Error(`连到的库不是预期的库：请求 ${target.database}，实际 ${parsed.database}`),
      { code: 'E_PG_MISMATCH' },
    );
  }

  const installedRow = await run(
    deps.psqlPath,
    [...baseArgs, ...queryArgs, extensionSql(requiredExtensions, { table: 'pg_extension', column: 'extname' })],
    env,
  );
  const availableRow = await run(
    deps.psqlPath,
    [
      ...baseArgs,
      ...queryArgs,
      extensionSql(requiredExtensions, { table: 'pg_available_extensions', column: 'name' }),
    ],
    env,
  );
  const installedExtensions = splitNames(installedRow);
  const availableExtensions = splitNames(availableRow);
  const missing = requiredExtensions.filter(
    (name) => !installedExtensions.includes(name) && !availableExtensions.includes(name),
  );
  if (missing.length > 0) {
    throw Object.assign(
      new Error(`目标实例缺扩展：${missing.join('、')}（向量检索与模糊匹配无法工作）`),
      { code: 'E_PG_EXTENSION' },
    );
  }

  return {
    identity: {
      database: parsed.database,
      serverPort: parsed.serverPort,
      dataDirectory: parsed.dataDirectory,
      version: parsed.version,
      installedExtensions,
      availableExtensions,
    },
    databaseUrl: buildDatabaseUrl(target),
  };
}
