/**
 * `withTestDb()` —— 每个 vitest worker 独立 schema `t{wid}` 的测试库工厂（S1-QA-01）。
 *
 * 每次调用默认**重建**该 worker 的 schema（DROP + CREATE + 迁移），让一个 test 文件
 * 从干净状态开始；文件内需要逐用例清空时调用 `reset()`（只 TRUNCATE
 * `current_schema()` 里的表，保留 schema_migrations/schema_meta）。
 *
 * 安全：
 * - URL 先过 `assertSafeTestDatabaseUrl`（5433 / 白名单 / 无 options/PGDATABASE 覆盖）；
 * - 连上后自证 current_database / current_schema=t{wid} / search_path 首项非 public /
 *   inet_server_port=5433 / data_directory 不是系统 PG；
 * - 扩展装在 public（一次），worker schema 只放业务表，避免第二个 worker 找不到 vector 类型；
 * - `kind='e2e'` 走 `DATABASE_URL_E2E`（`novel_agent_e2e`），与集成测试物理隔离。
 */
'use strict';

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { MIGRATIONS_DIR, runMigrations } from '../migrator';
import type { PgPool } from '../drivers/pg/pool';
import { assertSafeTestDatabaseUrl } from './test-env-guard';
import type { TestDbKind } from './test-env-guard';

export interface WithTestDbOptions {
  /** 默认从 process.env.DATABASE_URL_TEST / DATABASE_URL_E2E 或仓库 .env 读取。 */
  readonly url?: string;
  /** test（集成）或 e2e（Playwright）；默认 test。 */
  readonly kind?: TestDbKind;
  /** 默认 VITEST_WORKER_ID / 1。 */
  readonly workerId?: string;
  /** 默认 true：每次调用重建 schema，保证 test 文件间隔离。 */
  readonly recreate?: boolean;
  readonly max?: number;
}

export interface TestDb {
  readonly pool: PgPool;
  readonly schema: string;
  /** 只清当前 schema 的业务表（保留 schema_migrations/schema_meta）。 */
  reset(): Promise<void>;
  close(): Promise<void>;
}

interface ProofRow extends Record<string, unknown> {
  db: string;
  schema: string | null;
  search_path: string;
  port: number;
  data_dir: string;
}

const LEDGER_TABLES = new Set(['schema_migrations', 'schema_meta']);

const ENV_KEY_BY_KIND: Record<TestDbKind, string> = {
  test: 'DATABASE_URL_TEST',
  e2e: 'DATABASE_URL_E2E',
};

function findEnvFile(startDir: string): string | null {
  let dir = startDir;
  while (true) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function envFromFile(key: string): string | undefined {
  const file = findEnvFile(process.cwd());
  if (file === null) return undefined;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === key) return trimmed.slice(eq + 1).trim();
  }
  return undefined;
}

function resolveUrl(kind: TestDbKind, explicit?: string): string {
  const key = ENV_KEY_BY_KIND[kind];
  const raw = explicit ?? process.env[key] ?? envFromFile(key);
  if (raw === undefined || raw.trim() === '') {
    throw new Error(`${key} 未配置（QA-01 需要 5433 独立测试库；先跑 pnpm test:env-up）`);
  }
  return raw;
}

function resolveWorkerId(explicit?: string): string {
  const raw = explicit ?? process.env.VITEST_WORKER_ID ?? process.env.VITEST_POOL_ID ?? '1';
  const digits = raw.replace(/\D/gu, '');
  return digits === '' ? '1' : digits;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/gu, '""')}"`;
}

function isSystemDataDir(dataDir: string): boolean {
  return dataDir
    .replace(/\\/gu, '/')
    .toLowerCase()
    .includes('program files/postgresql');
}

async function ensurePublicExtensions(admin: Pool): Promise<void> {
  for (const extension of ['vector', 'pg_trgm', 'pgcrypto']) {
    await admin.query(`CREATE EXTENSION IF NOT EXISTS ${extension}`);
  }
}

/** 建/重建 worker schema（在 public search_path 的管理连接上执行）。 */
async function ensureSchema(
  url: string,
  schema: string,
  recreate: boolean,
): Promise<void> {
  const admin = new Pool({
    connectionString: url,
    max: 1,
    options: '-c search_path=public',
    application_name: 'novel-agent-test-admin',
    connectionTimeoutMillis: 3_000,
  });
  try {
    await ensurePublicExtensions(admin);
    if (recreate) {
      await admin.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
      await admin.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
    } else {
      await admin.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
    }
  } finally {
    await admin.end().catch(() => undefined);
  }
}

async function proveTestConnection(
  pool: Pool,
  expectedDb: string,
  schema: string,
  expectedPort: number,
): Promise<void> {
  const result = await pool.query<ProofRow>(
    `SELECT current_database() AS db,
            current_schema() AS schema,
            current_setting('search_path') AS search_path,
            inet_server_port() AS port,
            current_setting('data_directory') AS data_dir`,
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('测试库自证失败：没有返回行');
  const firstSearchPath = row.search_path.split(',')[0]?.trim() ?? '';
  if (row.db !== expectedDb) {
    throw new Error(`测试库自证失败：current_database=${row.db} ≠ ${expectedDb}`);
  }
  if (row.schema !== schema) {
    throw new Error(`测试库自证失败：current_schema=${String(row.schema)} ≠ ${schema}`);
  }
  if (firstSearchPath === 'public') {
    throw new Error('测试库自证失败：search_path 首项是 public（会被越界清库）');
  }
  if (row.port !== expectedPort) {
    throw new Error(`测试库自证失败：inet_server_port=${String(row.port)} ≠ ${String(expectedPort)}`);
  }
  if (isSystemDataDir(row.data_dir)) {
    throw new Error(`测试库自证失败：data_directory=${row.data_dir} 是系统 PG（禁止）`);
  }
}

/**
 * 1 行用法：
 *   const db = await withTestDb();
 *   beforeEach(() => db.reset());
 *   afterAll(() => db.close());
 */
export async function withTestDb(options: WithTestDbOptions = {}): Promise<TestDb> {
  const kind = options.kind ?? 'test';
  const rawUrl = resolveUrl(kind, options.url);
  const url = assertSafeTestDatabaseUrl(rawUrl);
  const schema = `t${resolveWorkerId(options.workerId)}`;
  if (!/^t\d+$/u.test(schema)) throw new Error(`worker schema 非法：${schema}`);
  const dbName = decodeURIComponent(url.pathname.replace(/^\/+/u, ''));
  const expectedName = kind === 'e2e' ? /^novel_agent_e2e$/u : /^novel_agent_test_.+$/u;
  if (!expectedName.test(dbName)) {
    throw new Error(`${kind} 测试库名非法：${dbName}（禁止连用户库）`);
  }
  const expectedPort = Number.parseInt(url.port, 10);
  const recreate = options.recreate !== false;
  const workerId = Number.parseInt(schema.slice(1), 10);

  // 同一 worker 的多个 test 文件必须串行使用 t{wid}：Vitest 可能在当前文件 afterAll
  // 之前就启动下一个文件的 beforeAll；若两个工厂同时 DROP/CREATE t1，先启动的文件
  // 会在中途失去 works 等表（实测 case-3 起 relation "works" does not exist）。
  // 按 worker 取会话级 advisory lock：不同 worker schema 不同、互不阻塞。
  const lockPool = new Pool({
    connectionString: rawUrl,
    max: 1,
    application_name: 'novel-agent-test-lock',
    connectionTimeoutMillis: 3_000,
  });
  // EX-22 / 57P01：`pg_restore --clean` 与 `pg_terminate_backend` 会踢掉本库全部空闲连接，
  // 含这把 advisory lock 的连接。无 `error` 监听即 uncaughtException（实测会打断整个测试文件）。
  lockPool.on('error', () => undefined);
  let lockClient: PoolClient | null = null;
  let pool: Pool | null = null;

  try {
    lockClient = await lockPool.connect();
    // 这把锁连接是**已 checkout** 的客户端，pg 的 idleListener 不覆盖它；
    // 恢复类用例（`pg_restore --clean` / `pg_terminate_backend`）会把它杀掉 → 无监听即 uncaughtException。
    lockClient.on('error', () => undefined);
    await lockClient.query('SELECT pg_advisory_lock(20261020, $1)', [workerId]);

    await ensureSchema(rawUrl, schema, recreate);

    pool = new Pool({
      connectionString: rawUrl,
      max: options.max ?? 4,
      options: `-c search_path=${schema},public`,
      application_name: 'novel-agent-test',
      connectionTimeoutMillis: 3_000,
    });
    // 同 lockPool：恢复/踢连接时 idle client 的 error 必须有人接，否则抛到进程外层。
    pool.on('error', () => undefined);
    await proveTestConnection(pool, dbName, schema, expectedPort);
    await runMigrations(pool, MIGRATIONS_DIR, `test-with-test-db:${kind}`);

    const testPool = pool;
    return {
      pool: testPool as PgPool,
      schema,
      async reset(): Promise<void> {
        // table_schema 必须限定 current_schema()：并行 worker 各自一个 schema，不能互相清空
        const tables = await testPool.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables
            WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`,
        );
        const names = tables.rows
          .map((row) => row.table_name)
          .filter((name) => !LEDGER_TABLES.has(name));
        if (names.length === 0) return;
        await testPool.query(
          `TRUNCATE TABLE ${names.map((name) => `${quoteIdent(schema)}.${quoteIdent(name)}`).join(', ')} RESTART IDENTITY CASCADE`,
        );
      },
      async close(): Promise<void> {
        await testPool.end().catch(() => undefined);
        if (lockClient !== null) {
          await lockClient
            .query('SELECT pg_advisory_unlock(20261020, $1)', [workerId])
            .catch(() => undefined);
          lockClient.release();
          lockClient = null;
        }
        await lockPool.end().catch(() => undefined);
      },
    };
  } catch (error) {
    await pool?.end().catch(() => undefined);
    if (lockClient !== null) {
      await lockClient
        .query('SELECT pg_advisory_unlock(20261020, $1)', [workerId])
        .catch(() => undefined);
      lockClient.release();
    }
    await lockPool.end().catch(() => undefined);
    throw error;
  }
}
