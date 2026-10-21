/**
 * 测试环境越界守卫（S1-QA-01 / 架构 §3.4 v1.4 C4）。
 *
 * 硬约束：
 * - PG：库名 `^novel_agent_(test_.+|e2e)$`、端口 **5433**；第 0 层拒绝
 *   `options=`、`PGSERVICEFILE`、`PGDATABASE` 覆盖、`dbname` 与路径不一致；
 * - Redis：端口 **6380**，test index 15 / e2e index 14；6379 是用户手工实例，一律拒绝。
 *
 * 本模块**不 import pg/ioredis、不建立任何连接**——守卫失败必须在连接之前。
 */
'use strict';

export type TestDbKind = 'test' | 'e2e';

const TEST_PG_PORT = '5433';
const TEST_REDIS_PORT = '6380';
const TEST_DB_NAME = /^novel_agent_(test_.+|e2e)$/u;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class TestEnvironmentGuardError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`测试环境守卫拒绝：${reason}`);
    this.name = 'TestEnvironmentGuardError';
    this.reason = reason;
  }
}

function parseUrl(raw: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TestEnvironmentGuardError(`${label} 不是合法 URL`);
  }
  return url;
}

function databaseName(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\/+/u, ''));
}

function assertLocalHost(url: URL, label: string): void {
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  if (!LOCAL_HOSTS.has(host) && !LOCAL_HOSTS.has(url.hostname)) {
    throw new TestEnvironmentGuardError(`${label} 只允许本机 host（收到 ${url.hostname}）`);
  }
}

/** 第 0 层 PG 守卫；返回解析后的 URL（不连接）。 */
export function assertSafeTestDatabaseUrl(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
): URL {
  const url = parseUrl(raw, 'DATABASE_URL_TEST');
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new TestEnvironmentGuardError(`DATABASE_URL_TEST 必须是 postgres 协议（收到 ${url.protocol}）`);
  }
  assertLocalHost(url, 'DATABASE_URL_TEST');
  const dbName = databaseName(url);
  if (!TEST_DB_NAME.test(dbName)) {
    throw new TestEnvironmentGuardError(
      `库名 ${dbName} 不符合 ^novel_agent_(test_.+|e2e)$（禁止连用户库）`,
    );
  }
  if (url.port !== TEST_PG_PORT) {
    throw new TestEnvironmentGuardError(
      `端口必须是 ${TEST_PG_PORT} 独立测试实例（收到 ${url.port || '默认 5432'}；禁止碰 5432 用户服务）`,
    );
  }

  const options = url.searchParams.getAll('options');
  if (options.some((value) => value.trim() !== '')) {
    throw new TestEnvironmentGuardError(
      `连接串不得包含 options=（收到 ${options.join(' | ')}；禁止用 options 绕过 search_path 自证）`,
    );
  }
  const dbnameParams = url.searchParams.getAll('dbname');
  if (dbnameParams.some((value) => value !== dbName)) {
    throw new TestEnvironmentGuardError(
      `dbname 参数（${dbnameParams.join(' | ')}）与 URL 路径（${dbName}）不一致`,
    );
  }
  // libpq/node-postgres 允许 URL 查询参数覆盖 host/port/user 等组件——这是比 options 更隐蔽的越界路径
  for (const key of ['host', 'hostaddr', 'port', 'user', 'password'] as const) {
    const values = url.searchParams.getAll(key);
    if (values.length > 0) {
      throw new TestEnvironmentGuardError(
        `连接串不得用 ${key}= 查询参数覆盖 URL 组件（收到 ${values.join(' | ')}）`,
      );
    }
  }
  if ((env.PGSERVICEFILE ?? '').trim() !== '') {
    throw new TestEnvironmentGuardError('PGSERVICEFILE 已设置（禁止用服务文件覆盖连接参数）');
  }
  if ((env.PGDATABASE ?? '').trim() !== '') {
    throw new TestEnvironmentGuardError('PGDATABASE 已设置（禁止环境变量覆盖测试库名）');
  }
  const pgPort = (env.PGPORT ?? '').trim();
  if (pgPort !== '' && pgPort !== TEST_PG_PORT) {
    throw new TestEnvironmentGuardError(`PGPORT=${pgPort} 覆盖了测试端口（必须 ${TEST_PG_PORT}）`);
  }
  return url;
}

/** Redis 守卫（test index 15 / e2e index 14）。 */
export function assertSafeTestRedisUrl(
  raw: string,
  kind: TestDbKind = 'test',
  env: NodeJS.ProcessEnv = process.env,
): URL {
  void env;
  const url = parseUrl(raw, 'TEST_REDIS_URL');
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new TestEnvironmentGuardError(`Redis URL 必须是 redis 协议（收到 ${url.protocol}）`);
  }
  assertLocalHost(url, 'TEST_REDIS_URL');
  if (url.port !== TEST_REDIS_PORT) {
    throw new TestEnvironmentGuardError(
      `Redis 端口必须是 ${TEST_REDIS_PORT} 测试实例（收到 ${url.port || '默认 6379'}；禁止碰 6379 用户实例）`,
    );
  }
  const index = Number.parseInt(url.pathname.replace(/^\//u, '') || '0', 10);
  const expected = kind === 'test' ? 15 : 14;
  if (index !== expected) {
    throw new TestEnvironmentGuardError(
      `${kind} Redis 必须使用 index ${String(expected)}（收到 ${String(index)}；防止集成/E2E 互相清空）`,
    );
  }
  return url;
}

/** CLI/进程入口：守卫失败 → stderr + exit 1，且**不建立连接**。 */
export function enforceTestEnvironmentOrExit(
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
): URL {
  try {
    return assertSafeTestDatabaseUrl(raw, env);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(1);
  }
}
