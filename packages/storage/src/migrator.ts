/**
 * 迁移运行器（EX-14 / 架构 §5.4 / §11 启动序「迁移」步）。
 *
 * 口径：
 * - 迁移文件 = src/migrations/*.sql，按文件名排序执行（0000_extensions → 0001_schema_v1 …）
 * - **每条迁移一个事务**（PG 的 DDL 可回滚，失败时该条自动回滚）
 * - 文件含 `-- migrate:no-transaction` 时该条**不进事务**（§5.4-3④：CONCURRENTLY 不能在事务里）
 * - 账本表 schema_migrations：id/checksum/applied_at/app_version/duration_ms（唯一事实源在本文件）
 * - **已应用迁移文件的 checksum 与账本不一致 = 篡改 → 抛错拒绝启动**（§5.4-1）
 * - **升级前必须产出 pg_dump -Fc 备份**（§5.4-2，由 beforeUpgrade 钩子注入，不可跳过）
 * - **库内 schema_version 高于代码期望 = 降级安装 → 抛错拒绝启动**（§5.4-1）
 */
'use strict';

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

/**
 * 当前代码期望的 schema 版本（与 0001_schema_v1 对应）。
 * 库内 schema_meta.schema_version 高于此值 = 新版本写过库又回退旧代码 → 拒绝启动。
 */
export const SCHEMA_VERSION = 2;

/** 迁移文件所在目录（`packages/storage/src/migrations`）。 */
export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/** 账本表 DDL（与 §5.2 schema_migrations 一致）。 */
const ENSURE_LEDGER_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  app_version text NOT NULL,
  duration_ms integer NOT NULL
)`;

/** 单个迁移文件（含 sha256 校验和）。 */
export interface MigrationFile {
  readonly id: string;
  readonly sql: string;
  readonly checksum: string;
  /** 声明 `-- migrate:no-transaction`：该迁移不包事务（CONCURRENTLY 类）。 */
  readonly noTransaction: boolean;
}

/** 已应用的迁移行。 */
export interface AppliedMigration {
  readonly id: string;
  readonly checksum: string;
}

/** 迁移结果报告（/doctor 的 migrations_checksum 项与启动日志共用）。 */
export interface MigrateReport {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
  readonly expected: readonly string[];
  readonly schemaVersion: number;
  /** 升级前备份是否已产出（空库首建为 false——没有可备份的数据）。 */
  readonly backedUp: boolean;
}

/** 运行参数。 */
export interface MigrateOptions {
  /**
   * 升级前备份钩子（§5.4-2）。仅在「本次有迁移要执行 且 库内已有业务表」时调用——
   * 空库首建没有可备份的数据，不应产生噪声备份文件。
   */
  readonly beforeUpgrade?: (pending: readonly string[]) => Promise<void>;
  /** 迁移目录（默认 MIGRATIONS_DIR；测试可指向临时目录）。 */
  readonly dir?: string;
}

/** 内容校验和（sha256 hex）。 */
export function computeChecksum(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** 文件名排序（0000_ → 0001_ …字典序即执行序）。 */
export function sortMigrationIds(ids: readonly string[]): string[] {
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 是否声明「不进事务」（§5.4-3④）。 */
export function isNoTransaction(sql: string): boolean {
  return /^\s*--\s*migrate:\s*no-transaction\b/m.test(sql);
}

/** 读取迁移目录；**目录不存在或为空直接失败**——否则打包后路径不对会静默变成空库却报「迁移完成」（实测踩到）。 */
export async function loadMigrationFiles(dir: string = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    throw new Error(`迁移目录不存在：${dir}（${(error as Error).message}）`);
  }
  const files: MigrationFile[] = [];
  for (const name of sortMigrationIds(names.filter((n) => n.endsWith('.sql')))) {
    const sql = await readFile(join(dir, name), 'utf8');
    files.push({
      id: name,
      sql,
      checksum: computeChecksum(sql),
      noTransaction: isNoTransaction(sql),
    });
  }
  if (files.length === 0) {
    throw new Error(`迁移目录为空：${dir}（至少应有 0000_extensions.sql）`);
  }
  return files;
}

/** 篡改错误（携带期望/实际校验和，供启动失败页展示）。 */
export class MigrationChecksumError extends Error {
  constructor(
    readonly id: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `迁移文件 ${id} 的 checksum 与 schema_migrations 不一致（expected ${expected}, actual ${actual}）——按 EX-14 拒绝启动`,
    );
    this.name = 'MigrationChecksumError';
  }
}

/**
 * 账本孤儿错误：库里记着「已应用」，仓库里却没有对应迁移文件。
 * 与 checksum 篡改是两类问题，不能混用错误码——修复方式也不同。
 */
export class MigrationLedgerError extends Error {
  constructor(readonly ids: readonly string[]) {
    super(
      `schema_migrations 存在仓库里没有的账本行：${ids.join(', ')}——` +
        '疑似从只含部分迁移的提交克隆、迁移文件被误删或未提交。拒绝继续，避免迁移序静默错位',
    );
    this.name = 'MigrationLedgerError';
  }
}

/** 降级安装错误（库内版本比代码新）。 */
export class SchemaVersionError extends Error {
  constructor(
    readonly dbVersion: number,
    readonly codeVersion: number,
  ) {
    super(`库内 schema_version=${dbVersion} 高于代码期望的 ${codeVersion}——疑似降级安装，拒绝启动（§5.4-1）`);
    this.name = 'SchemaVersionError';
  }
}

/** 读库内 schema_version（表不存在 → 0 = 空库）。 */
async function readDbSchemaVersion(pool: Pool): Promise<number> {
  try {
    const result = await pool.query<{ value: string }>(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'",
    );
    const raw = result.rows[0]?.value;
    return raw === undefined ? 0 : Number.parseInt(raw, 10);
  } catch {
    return 0; // schema_meta 尚未创建 = 空库
  }
}

/** 库内是否已有业务表（决定是否需要「升级前备份」）。 */
async function hasBusinessTables(pool: Pool): Promise<boolean> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name NOT IN ('schema_migrations')`,
  );
  return Number.parseInt(result.rows[0]?.count ?? '0', 10) > 0;
}

/** 执行单条迁移（事务档 / 非事务档）。 */
async function applyOne(pool: Pool, file: MigrationFile, appVersion: string): Promise<void> {
  const started = Date.now();
  const client = await pool.connect();
  const insertLedger = (): Promise<unknown> =>
    client.query(
      `INSERT INTO schema_migrations (id, checksum, app_version, duration_ms)
       VALUES ($1, $2, $3, $4)`,
      [file.id, file.checksum, appVersion, Date.now() - started],
    );

  if (file.noTransaction) {
    try {
      await client.query(file.sql);
      await insertLedger();
    } finally {
      client.release();
    }
    return;
  }

  try {
    await client.query('BEGIN');
    await client.query(file.sql);
    await insertLedger();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** 写回 schema_meta（schema_version / app_version）。 */
async function writeSchemaMeta(pool: Pool, appVersion: string): Promise<void> {
  await pool.query(
    `INSERT INTO schema_meta (key, value, updated_at) VALUES
       ('schema_version', $1, now()),
       ('app_version', $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [String(SCHEMA_VERSION), appVersion],
  );
}

/** 运行迁移（校验和 → 升级前备份 → 逐条事务 → 写版本）。 */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string = MIGRATIONS_DIR,
  appVersion = '0.1.0',
  options: MigrateOptions = {},
): Promise<MigrateReport> {
  await pool.query(ENSURE_LEDGER_SQL);

  const dbVersion = await readDbSchemaVersion(pool);
  if (dbVersion > SCHEMA_VERSION) throw new SchemaVersionError(dbVersion, SCHEMA_VERSION);

  const appliedRows = await pool.query<AppliedMigration>(
    'SELECT id, checksum FROM schema_migrations ORDER BY id',
  );
  const applied = new Map(appliedRows.rows.map((r) => [r.id, r.checksum]));
  const files = await loadMigrationFiles(options.dir ?? migrationsDir);

  // 校验和校验：已应用的文件被改动 → 篡改，拒绝继续（连备份都不做，直接失败）。
  for (const file of files) {
    const recorded = applied.get(file.id);
    if (recorded !== undefined && recorded !== file.checksum) {
      throw new MigrationChecksumError(file.id, recorded, file.checksum);
    }
  }

  // 双向差集：只查「文件有、账本无」会把「账本有、文件已无」的孤儿行静默放过。
  // 典型场景：从只含部分迁移的提交克隆、迁移文件被误删/未提交（本项目 0039~0042
  // 就曾是未跟踪文件）——库里记着已应用，代码里却没有，升级序与模板指针都会错位。
  const expectedIds = new Set(files.map((file) => file.id));
  const orphans = [...applied.keys()].filter((id) => !expectedIds.has(id));
  if (orphans.length > 0) throw new MigrationLedgerError(orphans);

  const pending = files.filter((file) => !applied.has(file.id));
  const alreadyApplied = files.filter((file) => applied.has(file.id)).map((f) => f.id);

  // 升级前备份（§5.4-2 不可跳过）：有待执行迁移且库内已有业务表时必须先备份。
  let backedUp = false;
  if (pending.length > 0 && (await hasBusinessTables(pool))) {
    if (options.beforeUpgrade !== undefined) {
      await options.beforeUpgrade(pending.map((f) => f.id));
      backedUp = true;
    } else {
      throw new Error('升级前备份钩子缺失：库内已有 schema，禁止在未备份的情况下执行迁移（§5.4-2）');
    }
  }

  const appliedNow: string[] = [];
  for (const file of pending) {
    await applyOne(pool, file, appVersion);
    appliedNow.push(file.id);
  }

  if (appliedNow.length > 0) await writeSchemaMeta(pool, appVersion);

  return {
    applied: appliedNow,
    alreadyApplied,
    expected: files.map((f) => f.id),
    schemaVersion: SCHEMA_VERSION,
    backedUp,
  };
}
