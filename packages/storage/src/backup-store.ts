/**
 * 备份账本（FR-17）：`backups` 表读写（与磁盘文件一一对应）。
 *
 * 保留策略由调用方（server backup runtime）执行：按 kind 取最旧 → 删文件 + 删行。
 */
'use strict';

import type { Pool } from 'pg';
import type { BackupKind } from './backup';

export interface BackupRecord {
  readonly id: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly kind: BackupKind;
  readonly schemaVersion: number;
  readonly encrypted: boolean;
  readonly sha256: string | null;
  readonly createdAt: Date;
}

interface BackupRow extends Record<string, unknown> {
  id: string;
  path: string;
  size_bytes: string | number;
  kind: BackupKind;
  schema_version: number;
  encrypted: boolean;
  sha256: string | null;
  created_at: Date;
}

const toBackup = (row: BackupRow): BackupRecord => ({
  id: row.id,
  path: row.path,
  sizeBytes: Number(row.size_bytes),
  kind: row.kind,
  schemaVersion: row.schema_version,
  encrypted: row.encrypted,
  sha256: row.sha256,
  createdAt: row.created_at,
});

export interface BackupStore {
  record(input: {
    path: string;
    sizeBytes: number;
    kind: BackupKind;
    schemaVersion?: number;
    encrypted: boolean;
    sha256?: string | null;
    /** 测试/FakeClock 可指定创建时间；缺省 now()。 */
    createdAt?: Date;
  }): Promise<BackupRecord>;
  list(limit?: number): Promise<readonly BackupRecord[]>;
  listByKind(kind: BackupKind): Promise<readonly BackupRecord[]>;
  get(id: string): Promise<BackupRecord | null>;
  delete(id: string): Promise<void>;
  /** 恢复后用：把恢复前的账本行写回（备份数据本身会把 backups 表回滚到 dump 时点）。 */
  restoreRows(rows: readonly BackupRecord[]): Promise<number>;
}

export function createBackupStore(pool: Pool): BackupStore {
  return {
    async record(input) {
      const result = await pool.query<BackupRow>(
        `INSERT INTO backups (path, size_bytes, kind, schema_version, encrypted, sha256, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now())) RETURNING *`,
        [
          input.path,
          input.sizeBytes,
          input.kind,
          input.schemaVersion ?? 1,
          input.encrypted,
          input.sha256 ?? null,
          input.createdAt ?? null,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('备份账本插入失败');
      return toBackup(row);
    },

    async list(limit = 50) {
      const result = await pool.query<BackupRow>(
        'SELECT * FROM backups ORDER BY created_at DESC LIMIT $1',
        [Math.min(Math.max(limit, 1), 500)],
      );
      return result.rows.map(toBackup);
    },

    async listByKind(kind) {
      const result = await pool.query<BackupRow>(
        'SELECT * FROM backups WHERE kind = $1 ORDER BY created_at ASC, id ASC',
        [kind],
      );
      return result.rows.map(toBackup);
    },

    async get(id) {
      const result = await pool.query<BackupRow>('SELECT * FROM backups WHERE id = $1', [id]);
      const row = result.rows[0];
      return row === undefined ? null : toBackup(row);
    },

    async delete(id) {
      await pool.query('DELETE FROM backups WHERE id = $1', [id]);
    },

    async restoreRows(rows) {
      let inserted = 0;
      for (const row of rows) {
        const result = await pool.query(
          `INSERT INTO backups (id, path, size_bytes, kind, schema_version, encrypted, sha256, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO NOTHING`,
          [
            row.id,
            row.path,
            row.sizeBytes,
            row.kind,
            row.schemaVersion,
            row.encrypted,
            row.sha256,
            row.createdAt,
          ],
        );
        inserted += result.rowCount ?? 0;
      }
      return inserted;
    },
  };
}
