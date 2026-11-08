/**
 * 桌面版库来源的判定（纯函数，main.ts 只负责执行它的结论）。
 *
 * 规则按「先不骗人」排序（2026-11-07 按用户裁决调整优先级：本机 PG 优先）：
 * 1. 显式配置（或 `NOVEL_DATABASE_URL`）说用哪个就用哪个；
 * 2. **没写过配置时，本机 PostgreSQL（默认端口 5432）优先**：端口上有实例在听就直接
 *    附着 `DEFAULT_TARGET`，不再问、也不沿用随包集群——随包只是本机不可用时的兜底。
 *    密码不对会走既有的 `db_connect`「重填密码」路径，填一次就存进 DPAPI，之后自动带上；
 * 3. 本机不在听：已有随包集群就沿用随包；什么都没有才问（默认选随包）。
 *
 * 依旧绝不「显式配置说外部却连不上就悄悄回落随包」：回落 = initdb 一个新空库 =
 * 用户以为书丢了。已有随包集群 + 本机可达时自动切外部不会丢书——数据还在随包
 * 集群里，向导里选回「随包数据库」就能看到。
 */
import type { DatabaseConfig } from './desktop-config';
import type { ExternalPgTarget } from '@novel/desktop-runtime';

export type DatabasePlan =
  | { readonly kind: 'external'; readonly target: ExternalPgTarget }
  | { readonly kind: 'bundled' }
  | { readonly kind: 'ask'; readonly suggested: 'external' | 'bundled'; readonly prefill: ExternalPgTarget }
  /** 显式指令本身写错了：必须停下来报原因，不能回落到随包（那会 initdb 出一个没人要的集群）。 */
  | { readonly kind: 'error'; readonly reason: string };

/** 首启表单的默认值：与 `.env` 的开发实例同源（回环 + 5432 + postgres + novel_agent）。 */
export const DEFAULT_TARGET: ExternalPgTarget = {
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  database: 'novel_agent',
};

/**
 * 解析 `postgres://user:pass@host:port/db`。
 *
 * 只接受这个形状；`postgresql://`、Unix socket、`?sslmode=` 之类一律判为不可用并说明原因，
 * 免得主进程拿着半截参数去连一个并不是用户想要的实例。
 */
export function parseDatabaseUrl(url: string): { readonly target: ExternalPgTarget } | { readonly error: string } {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return { error: '连接串不是合法 URL' };
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return { error: `连接串协议应为 postgres://（当前 ${parsed.protocol}）` };
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''));
  const host = parsed.hostname;
  const user = decodeURIComponent(parsed.username);
  if (host === '' || user === '' || database === '') {
    return { error: '连接串缺少主机、用户名或库名' };
  }
  const port = parsed.port === '' ? 5432 : Number(parsed.port);
  const target: ExternalPgTarget = {
    host,
    port,
    user,
    database,
    ...(parsed.password === '' ? {} : { password: decodeURIComponent(parsed.password) }),
  };
  return { target };
}

export interface DatabasePlanInput {
  /** `desktop-config.json` 里的 database 块；没写过就显式传 undefined。 */
  readonly saved: DatabaseConfig | undefined;
  /** `NOVEL_DATABASE_URL`：开发与冒烟脚本用它绕开向导。 */
  readonly envUrl?: string | null;
  /**
   * `NOVEL_DESKTOP_DB_SOURCE`：目前只认 `bundled`。
   * 无人值守冒烟用它把自己关进随包集群——`desktop-config.json` 是全局的，
   * 光换数据目录照样会附着到用户真库上跑迁移和整库备份。
   */
  readonly envSource?: string | null;
  /** 数据目录下已有随包集群。 */
  readonly bundledClusterExists: boolean;
  /** 默认端口（5432）上有东西在听：成立时直接附着本机 PG（没写过配置的前提下）。 */
  readonly defaultPortReachable: boolean;
}

/** 补齐表单缺省：只填了 host 也能启动（port/user/database 走默认值）。 */
function withDefaults(
  saved: NonNullable<DatabasePlanInput['saved']>,
): ExternalPgTarget | null {
  const host = saved.host ?? DEFAULT_TARGET.host;
  const port = saved.port ?? DEFAULT_TARGET.port;
  const user = saved.user ?? DEFAULT_TARGET.user;
  const database = saved.database ?? DEFAULT_TARGET.database;
  if (host === '' || user === '' || database === '') return null;
  return { host, port, user, database };
}

/**
 * 把 DPAPI 解出来的库密码并进附着目标。
 *
 * 这一步以前**根本不存在**：`planDatabaseSource` 给的 target 只有主机/端口/用户/库名，
 * 密码单独走 `resolveDatabasePlan()` 的返回值，谁也没把它合进去——于是自证用的 psql
 * 一直是没有密码状态。它不会报「密码错」，而是卡在取密码的交互提示上直到超时
 * （libpq 从控制台取密码，GUI 进程没有控制台），现场只剩一句 `Command failed: …psql.exe…`。
 * 独立测试与集成用例连的都是 `--auth=trust` 的实例，不需要密码，所以从没暴露过。
 *
 * 空密码不写这个字段：trust 实例本来就不需要，硬塞空串只会让连接串多一个空段。
 */
export function withAttachedPassword(
  target: ExternalPgTarget,
  password: string | undefined,
): ExternalPgTarget {
  return password === undefined || password === '' ? target : { ...target, password };
}

export function planDatabaseSource(input: DatabasePlanInput): DatabasePlan {
  // 排在 envUrl 前：冒烟要的是「一定不碰真库」，一条残留的 NOVEL_DATABASE_URL 不该把它带出去。
  if (input.envSource?.trim() === 'bundled') return { kind: 'bundled' };

  const envUrl = input.envUrl ?? '';
  if (envUrl !== '') {
    const parsed = parseDatabaseUrl(envUrl);
    return 'error' in parsed ? { kind: 'error', reason: `NOVEL_DATABASE_URL：${parsed.error}` } : { kind: 'external', target: parsed.target };
  }

  if (input.saved?.source === 'bundled') return { kind: 'bundled' };
  if (input.saved?.source === 'external') {
    const target = withDefaults(input.saved);
    // 选了外部却填不全：停下来问，绝不悄悄改用随包集群——那会新建一个空库，
    // 用户的书还在原处，界面却像丢了档。
    if (target === null) {
      return { kind: 'error', reason: '配置里选择了「本机已有的 PostgreSQL」，但主机/用户名/库名不完整' };
    }
    return { kind: 'external', target };
  }

  // 没写过配置：本机 PostgreSQL（默认端口）优先（2026-11-07 用户裁决）。
  // 随包集群只是「本机不可用」时的兜底——不该因为曾经 initdb 过就永久接管库来源。
  if (input.defaultPortReachable) {
    return { kind: 'external', target: DEFAULT_TARGET };
  }
  if (input.bundledClusterExists) return { kind: 'bundled' };
  return { kind: 'ask', suggested: 'bundled', prefill: DEFAULT_TARGET };
}
