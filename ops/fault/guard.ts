/**
 * 故障注入工具箱的安全护栏（S2-QA-03 / 架构 §4.5 纪律）。
 *
 * 铁律：
 * - PG 只允许 **5433 测试实例**，库名必须是 `novel_agent*`；
 * - Redis 只允许 **6380 测试实例**（6379 是用户实例）；
 * - 任何破坏性动作执行前必须先打印「影响的库/实例/连接数」；
 * - **禁止**出现裸 `pg_ctl stop`（无 `-D`）、禁止操作 `postgresql-x64-16` 服务。
 */
'use strict';

export const TEST_PG_PORT = 5433;
export const TEST_REDIS_PORT = 6380;

const PROTECTED_DATABASES = [/^postgres$/, /^template[01]$/, /^llm_helper$/, /^ashare_fund/];
const FORBIDDEN_SERVICE = /postgresql-x64-16/i;

function parseUrl(raw: string, kind: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${kind} 连接串无法解析（不在日志打印内容）`);
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) && kind === 'PG') {
    throw new Error(`PG 连接串协议非法：${url.protocol}`);
  }
  if (kind === 'Redis' && !['redis:', 'rediss:'].includes(url.protocol)) {
    throw new Error(`Redis 连接串协议非法：${url.protocol}`);
  }
  return url;
}

export function databaseOf(raw: string): string {
  return decodeURIComponent(parseUrl(raw, 'PG').pathname.replace(/^\//u, ''));
}

/** PG 目标护栏：端口必须是 5433，库名必须是 novel_agent*，且不在保护名单。 */
export function assertPostgresTestTarget(raw: string): URL {
  const url = parseUrl(raw, 'PG');
  const port = Number(url.port === '' ? '5432' : url.port);
  if (port !== TEST_PG_PORT) {
    throw new Error(
      `拒绝 PG 目标端口 ${String(port)}：故障注入只允许 ${String(TEST_PG_PORT)} 测试实例；5432 是用户服务 postgresql-x64-16，任何脚本/测试都不得停止或修改`,
    );
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//u, ''));
  if (name === '' || PROTECTED_DATABASES.some((re) => re.test(name)) || !/^novel_agent/u.test(name)) {
    throw new Error(`拒绝库 "${name}"：故障注入只允许 novel_agent*（postgres/template*/llm_helper/ashare_fund* 为红线）`);
  }
  return url;
}

/** Redis 目标护栏：端口必须是 6380。 */
export function assertRedisTestTarget(raw: string): URL {
  const url = parseUrl(raw, 'Redis');
  const port = Number(url.port === '' ? '6379' : url.port);
  if (port !== TEST_REDIS_PORT) {
    throw new Error(
      `拒绝 Redis 端口 ${String(port)}：故障注入只允许 ${String(TEST_REDIS_PORT)} 测试实例；6379 是用户实例`,
    );
  }
  return url;
}

/** 命令护栏：禁止裸 pg_ctl stop / 禁止系统服务。 */
export function assertSafeCommand(argv: readonly string[]): void {
  const joined = argv.join(' ');
  if (FORBIDDEN_SERVICE.test(joined)) {
    throw new Error('拒绝操作 postgresql-x64-16：系统 PG 服务严禁停止/修改');
  }
  const isPgCtlStop = /\bpg_ctl(\.exe)?\b/u.test(joined) && /\bstop\b/u.test(joined);
  if (isPgCtlStop && !/(^|\s)-D(\s|$)/u.test(joined)) {
    throw new Error('拒绝裸 pg_ctl stop：必须显式指定 -D <测试集群数据目录>');
  }
  if (/\b(SHUTDOWN|shutdown)\b/u.test(joined) && /\bNOSAVE\b/u.test(joined) && !/:6380\b/u.test(joined)) {
    throw new Error('拒绝在非 6380 实例上执行 SHUTDOWN NOSAVE');
  }
}

/** 执行前计划（必须打印，不允许裸操作）。 */
export function planLines(input: {
  readonly kind: 'postgres' | 'redis';
  readonly action: string;
  readonly host: string;
  readonly port: number;
  readonly databases?: readonly string[];
  readonly connections?: number;
  readonly note?: string;
}): readonly string[] {
  return [
    `[fault] 目标类型：${input.kind}`,
    `[fault] 目标实例：${input.host}:${String(input.port)}`,
    ...(input.databases === undefined ? [] : [`[fault] 影响库：${input.databases.join(', ')}`]),
    ...(input.connections === undefined ? [] : [`[fault] 当前连接数：${String(input.connections)}`]),
    `[fault] 动作：${input.action}`,
    ...(input.note === undefined ? [] : [`[fault] 说明：${input.note}`]),
    '[fault] 安全边界：只允许 5433 PG / 6380 Redis 测试实例，禁止 5432/6379 与 postgresql-x64-16',
  ];
}
