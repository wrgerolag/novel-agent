/**
 * 随包捆绑的确定性计划（S3-INF-01 ③，架构 ADR-21 路径 A / §11）。
 *
 * 这里只放**纯函数**：清单、体积合计、端口降级、首启模板配置、数据目录保留策略。
 * 真实测量（fs 扫描、initdb 计时、TCP 探测）在 `ops/desktop-preflight.ts`，
 * 结论报告在 `docs/S3-INF-01-随包可行性验证-v1.md`。
 *
 * 为什么单独成模块：这些判定决定「装得下吗 / 端口撞了怎么办 / 卸载会不会删掉用户的书」，
 * 必须能在没有安装包、没有干净机器的情况下被穷举验证（错一条就是用户丢数据）。
 */
'use strict';

/** 本机 QA 预留端口：随包实例不得占用（架构 §12 测试纪律「只允许 5433 PG 与 6380 Redis」）。 */
export const QA_RESERVED_PORTS = Object.freeze({ pg: 5433, redis: 6380 });

/** 默认端口（开发机沿用安装版：5432 / 6379）。 */
export const DEFAULT_PORTS = Object.freeze({ pg: 5432, redis: 6379 });

/**
 * 降级阶梯：跳过 QA 预留端口，且避开 Windows 常见保留段。
 * 顺序即优先级，第一条可用者胜出（确定性，不随机——随机端口会让用户第二次启动连不上自己的库）。
 */
export const PORT_LADDER = Object.freeze({
  pg: [5432, 5434, 5435, 5436, 5437, 5438] as const,
  redis: [6379, 6381, 6382, 6383, 6384, 6385] as const,
});

/** initdb/postgres/pg_ctl 等必须进包的 PG 可执行文件（缺一个就起不来或无法备份）。 */
export const PG_BUNDLE_BINS = Object.freeze([
  'initdb.exe',
  'postgres.exe',
  'pg_ctl.exe',
  'pg_isready.exe',
  'psql.exe',
  'pg_dump.exe',
  'pg_dumpall.exe',
  'pg_restore.exe',
]);

/**
 * `bin/*.exe` 自身加载的运行库（Windows 的 DLL 搜索顺序是「exe 同目录 → 系统目录 → PATH」，
 * 所以这些文件必须与 exe 同级放，放进 `lib/` 不起作用）。
 *
 * **实测得来，不是抄清单**：把每个 exe 单独放进空目录、PATH 只留 `System32`，
 * 缺件时 Windows 返回 `0xC0000135`（STATUS_DLL_NOT_FOUND）且 **stderr 为空**；
 * 逐个补上再跑 `--version`，跑通后反向裁剪掉用不上的。此前包里没有这些 DLL，
 * 本机之所以能跑是因为系统装过 PostgreSQL、PATH 里有它的 `bin`——
 * 用户双击快捷方式时 PATH 不带它，于是附着外部 PG 直接失败（现场报错只有一句 `Command failed: …psql.exe …`）。
 * `psql` 是附着自证用的，`pg_dump`/`pg_restore` 是升级前备份用的，`postgres`/`initdb`/`pg_ctl` 是随包模式用的。
 */
export const PG_BUNDLE_DLLS = Object.freeze([
  'icudt67.dll',
  'icuin67.dll',
  'icuuc67.dll',
  'libcrypto-3-x64.dll',
  'libiconv-2.dll',
  'libintl-9.dll',
  'liblz4.dll',
  'libpq.dll',
  'libssl-3-x64.dll',
  'libwinpthread-1.dll',
  'libxml2.dll',
  'libzstd.dll',
  'zlib1.dll',
]);

/** `0xC0000135`：exe 加载不到依赖 DLL 时的 Windows 退出码（psql/pg_ctl 等一律以此形态失败）。 */
export const WINDOWS_MISSING_DLL_EXIT_CODE = 3221225781;

/**
 * 必须整目录收进来的 PG 目录：
 * - `lib`：服务端与扩展 DLL（pgcrypto/pg_trgm/vector 等，`CREATE EXTENSION` 时按名字加载）；
 * - `share`：postgres.bki + system_*.sql（initdb 建库必需）、extension/*.control+*.sql、时区与错误信息。
 * 只挑单文件会踩「扩展装了但 CREATE EXTENSION 找不到 .so」这类只在现场才暴露的坑。
 * 注意 `libpq.dll` 与 ICU **不在这里**，它们在 `bin/`，见 `PG_BUNDLE_DLLS`。
 */
export const PG_BUNDLE_DIRS = Object.freeze(['lib', 'share']);

/**
 * 随包 Redis 需要的可执行与 cygwin 运行库（8.6.3 cygwin 构建，缺 cygwin1.dll 直接起不来）。
 *
 * 只收 server 与 cli：`redis-check-aof/rdb`、`redis-sentinel` 是 5.5MB 的服务端副本，
 * 而 ADR-20 已定「Redis 不是正确性依赖，丢了从 PG 重建」——
 * 为它们多背 16.6MB 不换任何保证，恢复工具改由安装目录临时调用。
 */
export const REDIS_BUNDLE_BINS = Object.freeze(['redis-server.exe', 'redis-cli.exe']);

export const REDIS_BUNDLE_DLLS = Object.freeze([
  'cygwin1.dll',
  'cygcrypto-3.dll',
  'cygssl-3.dll',
  'cygstdc++-6.dll',
  'cygiconv-2.dll',
  'cygintl-8.dll',
  'cygz.dll',
  'cyggcc_s-seh-1.dll',
]);

export type FileSizeProbe = (absolutePath: string) => number | null;
export type DirSizeProbe = (absolutePath: string) => number | null;

export interface BundleEntry {
  readonly label: string;
  readonly absolutePath: string;
  readonly bytes: number;
}

export interface BundlePlan {
  readonly entries: readonly BundleEntry[];
  readonly missing: readonly string[];
  readonly totalBytes: number;
  readonly pgBytes: number;
  readonly redisBytes: number;
}

/** 按清单算体积；`missing` 非空即视为不可打包（不得用 0 字节蒙混过关）。 */
export function planBundle(input: {
  readonly pgRoot: string;
  readonly redisRoot: string;
  readonly fileSize: FileSizeProbe;
  readonly dirSize: DirSizeProbe;
}): BundlePlan {
  const entries: BundleEntry[] = [];
  const missing: string[] = [];
  let pgBytes = 0;
  let redisBytes = 0;

  const addFile = (label: string, absolutePath: string, group: 'pg' | 'redis'): void => {
    const bytes = input.fileSize(absolutePath);
    if (bytes === null) {
      missing.push(label);
      return;
    }
    entries.push({ label, absolutePath, bytes });
    if (group === 'pg') pgBytes += bytes;
    else redisBytes += bytes;
  };

  const addDir = (label: string, absolutePath: string, group: 'pg' | 'redis'): void => {
    const bytes = input.dirSize(absolutePath);
    if (bytes === null) {
      missing.push(label);
      return;
    }
    entries.push({ label, absolutePath, bytes });
    if (group === 'pg') pgBytes += bytes;
    else redisBytes += bytes;
  };

  for (const bin of PG_BUNDLE_BINS) addFile(`pg/bin/${bin}`, `${input.pgRoot}/bin/${bin}`, 'pg');
  for (const dll of PG_BUNDLE_DLLS) addFile(`pg/bin/${dll}`, `${input.pgRoot}/bin/${dll}`, 'pg');
  for (const dir of PG_BUNDLE_DIRS) addDir(`pg/${dir}/**`, `${input.pgRoot}/${dir}`, 'pg');
  for (const bin of REDIS_BUNDLE_BINS) addFile(`redis/${bin}`, `${input.redisRoot}/${bin}`, 'redis');
  for (const dll of REDIS_BUNDLE_DLLS) addFile(`redis/${dll}`, `${input.redisRoot}/${dll}`, 'redis');

  return {
    entries,
    missing,
    totalBytes: pgBytes + redisBytes,
    pgBytes,
    redisBytes,
  };
}

/** 阶梯里第一个未被占用的端口；全被占用返回 null（调用方必须报错，不能悄悄换协议或拒启）。 */
export function pickPort(ladder: readonly number[], taken: ReadonlySet<number>): number | null {
  for (const port of ladder) {
    if (port === QA_RESERVED_PORTS.pg || port === QA_RESERVED_PORTS.redis) continue;
    if (!taken.has(port)) return port;
  }
  return null;
}

export interface PortPlan {
  readonly pg: number;
  readonly redis: number;
  /** 被降级替换掉的默认端口（首启向导据此提示用户）。 */
  readonly degraded: readonly DegradedPort[];
  readonly blocked: readonly ('pg' | 'redis')[];
}

export interface DegradedPort {
  readonly service: 'pg' | 'redis';
  readonly from: number;
  readonly to: number;
}

/**
 * 端口分配：默认 5432/6379，被占即按阶梯降级。
 * `blocked` 非空表示阶梯耗尽——此时首启必须停在提示页，
 * 不能「先起着再说」（换端口不告诉用户 = 下次启动连不上自己的库）。
 */
export function planPorts(taken: ReadonlySet<number>): PortPlan {
  const degraded: DegradedPort[] = [];
  const blocked: ('pg' | 'redis')[] = [];
  const used = new Set(taken);

  const pg = pickPort(PORT_LADDER.pg, used);
  if (pg === null) blocked.push('pg');
  else {
    used.add(pg);
    if (pg !== DEFAULT_PORTS.pg) degraded.push({ service: 'pg', from: DEFAULT_PORTS.pg, to: pg });
  }

  const redis = pickPort(PORT_LADDER.redis, used);
  if (redis === null) blocked.push('redis');
  else {
    used.add(redis);
    if (redis !== DEFAULT_PORTS.redis) {
      degraded.push({ service: 'redis', from: DEFAULT_PORTS.redis, to: redis });
    }
  }

  return {
    pg: pg ?? DEFAULT_PORTS.pg,
    redis: redis ?? DEFAULT_PORTS.redis,
    degraded,
    blocked,
  };
}

/** 首启向导文案（端口降级必须让用户看见并留下记录，不能静默改端口）。 */
export function portNotice(plan: PortPlan): string {
  if (plan.blocked.length > 0) {
    return `端口不足：${plan.blocked.join('、')} 的候选端口已全部被占用，请释放一个端口后重试。`;
  }
  if (plan.degraded.length === 0) {
    return `本地服务使用默认端口：PostgreSQL ${String(plan.pg)}、Redis ${String(plan.redis)}。`;
  }
  const parts = plan.degraded.map(
    (item) => `${item.service === 'pg' ? 'PostgreSQL' : 'Redis'} ${String(item.from)} 已被占用，改用 ${String(item.to)}`,
  );
  return `本地服务端口已自动调整：${parts.join('；')}。端口会写入运行时配置，下次启动沿用。`;
}

/**
 * 数据目录布局（ADR-21：解压到 `%LOCALAPPDATA%`，数据与程序分离）。
 * 升级/卸载的保留判定只依赖这里的路径集合，避免「顺手 rm -rf 整个应用目录」。
 */
export function dataDirs(root: string): {
  readonly pgData: string;
  readonly redisData: string;
  readonly backups: string;
  readonly logs: string;
  readonly runtime: string;
} {
  const base = root.replace(/[\\/]+$/u, '');
  return {
    pgData: `${base}/pgdata`,
    redisData: `${base}/redis`,
    backups: `${base}/backups`,
    logs: `${base}/logs`,
    runtime: `${base}/runtime.json`,
  };
}

export interface RetentionPlan {
  readonly keep: readonly string[];
  readonly remove: readonly string[];
  readonly reason: string;
}

/**
 * 卸载/升级的目录取舍（FR-21「升级保留数据」+ PRD 十一「数据属于用户」）。
 * 日志与运行时探测文件是可再生的，其余一律保留。
 */
export function planRetention(intent: 'upgrade' | 'uninstall', root: string): RetentionPlan {
  const dirs = dataDirs(root);
  if (intent === 'upgrade') {
    return {
      keep: [dirs.pgData, dirs.redisData, dirs.backups, dirs.logs],
      remove: [],
      reason: '升级只换程序与随包二进制；数据、AOF 与备份全部原地保留（升级前另行触发一次备份）',
    };
  }
  return {
    keep: [dirs.pgData, dirs.redisData, dirs.backups],
    remove: [dirs.logs, dirs.runtime],
    reason:
      '卸载保留书籍数据与备份，只清理可再生的日志与运行时端口记录；' +
      '删除数据需用户显式勾选并二次确认（不在本计划的默认路径内）',
  };
}

/**
 * cygwin 版 Redis（8.6.3 构建）的路径口径（S3-INF-01 实测）。
 *
 * `redis-server.exe` 的参数与 conf 里的 `dir` **只认 `/cygdrive/<盘>/…`**：
 * 传 `C:\Users\…\redis.conf` 或 `C:/Users/…/redis.conf` 都会被当成相对路径拼到当前工作目录，
 * 进程以 exit 1 退出并报 `Fatal error, can't open config file '/cygdrive/d/code/book/C:/Users/…'`。
 * 开发实例此前没踩到，是因为 ops 传的是仓库内**相对**路径（`ops/redis-dev.conf`）。
 * 随包场景 conf 必然在 `%LOCALAPPDATA%`（绝对路径），所以这层转换是启动前置条件。
 */
export function toCygdrivePath(windowsPath: string): string {
  const slash = windowsPath.split('\\').join('/');
  // 已经是 cygdrive/POSIX 形态或 UNC（\\server\share → //server/share）原样返回
  if (slash.startsWith('/')) return slash;
  const match = /^([A-Za-z]):(.*)$/u.exec(slash);
  if (match === null) return slash;
  const drive = match[1];
  const rest = match[2];
  if (drive === undefined || rest === undefined) return slash;
  return `/cygdrive/${drive.toLowerCase()}${rest}`;
}

/**
 * 一次性实例（预检/冒烟）用的备用端口：**永远排除默认 5432/6379 与 QA 预留端口**。
 *
 * 与 `planPorts()` 的区别是刻意的：随包实例的目标就是拿默认端口（拿不到才降级），
 * 而验证脚本临时起的实例若抢走 5432，用户下次装正式版时会看到「端口已被占用」，
 * 排查成本落在人身上——所以备用端口从阶梯第 2 档起取。
 */
export function sparePort(kind: 'pg' | 'redis', taken: ReadonlySet<number>): number | null {
  const ladder: readonly number[] = kind === 'pg' ? PORT_LADDER.pg.slice(1) : PORT_LADDER.redis.slice(1);
  return pickPort(ladder, taken);
}

/** 首启 postgresql.conf 追加段（只补未设置的项；listen_addresses 固定回环，符合 §6.1 的 db_listen_scope 要求）。 */
export function firstLaunchPostgresConf(port: number): string {
  return [
    '# novel-agent 随包实例首启模板（S3-INF-01；由 ops/bundle-pg-redis.ts 生成）',
    `port = ${String(port)}`,
    "listen_addresses = 'localhost'",
    'max_connections = 60',
    'shared_buffers = 128MB',
    'dynamic_shared_memory_type = windows',
    'wal_level = replica',
    'synchronous_commit = on',
    'log_destination = stderr',
    'logging_collector = on',
  ].join('\n');
}

/** 首启 redis.conf（AOF everysec + 回环绑定 + 独立数据目录，与 ADR-20 一致）。 */
export function firstLaunchRedisConf(port: number, dataDir: string): string {
  return [
    '# novel-agent 随包 Redis 首启模板（S3-INF-01；cygwin 8.6.3 构建）',
    'bind 127.0.0.1',
    `port ${String(port)}`,
    'daemonize no',
    `dir ${dataDir}`,
    'appendonly yes',
    'appendfsync everysec',
    'save ""',
    'maxmemory-policy noeviction',
    'databases 16',
  ].join('\n');
}
