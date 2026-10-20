/**
 * 迁移运行器（EX-14 / §11 启动序「迁移」步）。
 *
 * 口径（架构 §9.5、§5.2、§11）：
 * - 迁移文件 = src/migrations/*.sql，按文件名排序执行（drizzle-kit 生成，S1-DATA-01 起落文件）
 * - 每条迁移一个事务（PG 的 DDL 可回滚，失败时该条自动回滚）
 * - 账本表 schema_migrations：id/checksum/applied_at/app_version/duration_ms
 * - **已应用迁移文件的 checksum 与账本不一致 = 篡改 → 抛错**（§11「可维护」行：
 *   篡改任一已应用迁移文件的 checksum → 启动必须失败）
 */
'use strict';

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';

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
}

/** 内容校验和（sha256 hex）。 */
export function computeChecksum(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** 文件名排序（0000_ → 0001_ …字典序即执行序）。 */
export function sortMigrationIds(ids: readonly string[]): string[] {
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 读取迁移目录（不存在或为空 → 空列表，骨架期合法）。 */
export async function loadMigrationFiles(dir: string): Promise<MigrationFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const files: MigrationFile[] = [];
  for (const name of sortMigrationIds(names.filter((n) => n.endsWith('.sql')))) {
    const sql = await readFile(join(dir, name), 'utf8');
    files.push({ id: name, sql, checksum: computeChecksum(sql) });
  }
  return files;
}

/** 篡改错误（携带期望/实际校验和，供启动失败页展示）。 */
export class MigrationChecksumError extends Error {
  constructor(readonly id: string, readonly expected: string, readonly actual: string) {
    super(`迁移文件 ${id} 的 checksum 与 schema_migrations 不一致（expected ${expected}, actual ${actual}）——按 EX-14 拒绝启动`);
    this.name = 'MigrationChecksumError';
  }
}

/** 运行迁移（含校验和校验；每条一个事务）。 */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string,
  appVersion: string,
): Promise<MigrateReport> {
  await pool.query(ENSURE_LEDGER_SQL);
  const appliedRows = await pool.query<AppliedMigration>(
    'SELECT id, checksum FROM schema_migrations ORDER BY id',
  );
  const applied = new Map(appliedRows.rows.map((r) => [r.id, r.checksum]));
  const files = await loadMigrationFiles(migrationsDir);

  // 校验和校验：已应用的文件被改动 → 篡改，拒绝继续。
  for (const file of files) {
    const recorded = applied.get(file.id);
    if (recorded !== undefined && recorded !== file.checksum) {
      throw new MigrationChecksumError(file.id, recorded, file.checksum);
    }
  }

  const appliedNow: string[] = [];
  const alreadyApplied: string[] = [];
  for (const file of files) {
    if (applied.has(file.id)) {
      alreadyApplied.push(file.id);
      continue;
    }
    const started = Date.now();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(file.sql);
      await client.query(
        `INSERT INTO schema_migrations (id, checksum, app_version, duration_ms)
         VALUES ($1, $2, $3, $4)`,
        [file.id, file.checksum, appVersion, Date.now() - started],
      );
      await client.query('COMMIT');
      appliedNow.push(file.id);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    applied: appliedNow,
    alreadyApplied,
    expected: files.map((f) => f.id),
  };
}
