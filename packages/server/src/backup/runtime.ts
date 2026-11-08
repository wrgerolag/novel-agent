/**
 * 备份 / 恢复 / 删除运行时（S2-DATA-01 / FR-17）。
 *
 * 口径：
 * - 按 kind 保留：daily 7 / manual 10 / pre_upgrade 3 / pre_delete 3 份
 *   （按 `backups.created_at` 升序删最旧；文件与账本同步删；每类至少留 1 份）。
 *   此前只清 daily，manual / pre_delete / pre_upgrade 与每次导出都只进不出，
 *   单份全库 dump 实测约 1.2GB，长期自用必然写满盘；
 * - 备份默认不加密；`encrypt=true` 时必须给口令，产出 `.dump.enc`（AES-256-GCM）；
 * - 恢复前踢掉目标库活动连接（`datname = current_database()`），再加 `--clean --if-exists`；
 * - 加密备份解密到临时目录，恢复完必删（不留明文）；
 * - 全库清空（purge）前强制 `pre_delete` 备份。
 */
'use strict';

import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createBackupStore,
  dumpDatabase,
  restoreDump,
  sha256File,
  type BackupKind,
  type BackupRecord,
  type BackupStore,
  type PgPool,
} from '@novel/storage';

import { ApiError, notFoundError, validationError } from '../api/errors';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';

const BACKUP_KINDS: readonly BackupKind[] = ['manual', 'daily', 'pre_upgrade', 'pre_delete'];
const DAILY_KEEP = 7;
/** 各类备份的保留份数。每类至少留 1 份，见 pruneKind 的 floor。 */
const BACKUP_KEEP: Readonly<Record<BackupKind, number>> = {
  daily: DAILY_KEEP,
  manual: 10,
  pre_upgrade: 3,
  pre_delete: 3,
};
// 清空业务数据时保留账本类表：迁移账本、备份账本、审计日志（否则刚做的备份记录会被删掉）。
const LEDGER_TABLES = new Set(['schema_migrations', 'schema_meta', 'backups', 'audit_log']);

export interface BackupRuntimeOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly pool: PgPool | null;
  readonly store?: BackupStore;
  /** 测试注入：替换真实 pg_dump（返回假 DumpResult 并写文件）。 */
  readonly dump?: typeof dumpDatabase;
  /** 测试注入：替换真实 pg_restore。 */
  readonly restore?: typeof restoreDump;
}

export interface BackupRuntime {
  create(input: {
    kind?: string;
    encrypt?: boolean;
    passphrase?: string;
    label?: string;
    /** FakeClock（测试每日保留策略用）；缺省 now。 */
    now?: Date;
  }): Promise<Record<string, unknown>>;
  list(): Promise<{ items: readonly Record<string, unknown>[] }>;
  restore(input: { backupId?: string; passphrase?: string }): Promise<Record<string, unknown>>;
  purgeAll(input: { confirm?: unknown }): Promise<Record<string, unknown>>;
  pruneDaily(keep?: number): Promise<{ removed: number; remaining: number }>;
}

function view(record: BackupRecord): Record<string, unknown> {
  return {
    id: record.id,
    kind: record.kind,
    path: record.path,
    sizeBytes: record.sizeBytes,
    schemaVersion: record.schemaVersion,
    encrypted: record.encrypted,
    sha256: record.sha256,
    createdAt: record.createdAt.toISOString(),
  };
}

export function createBackupRuntime(options: BackupRuntimeOptions): BackupRuntime {
  const { config, logger, pool } = options;
  const dump = options.dump ?? dumpDatabase;
  const restore = options.restore ?? restoreDump;
  const store = options.store ?? (pool === null ? null : createBackupStore(pool));

  function requireStore(): BackupStore {
    if (store === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：备份账本不可用');
    return store;
  }

  async function pruneKind(
    kind: BackupKind,
    keep = BACKUP_KEEP[kind],
  ): Promise<{ removed: number; remaining: number }> {
    const rows = [...(await requireStore().listByKind(kind))];
    let removed = 0;
    // 至少留 1 份：即使把 keep 配成 0，也不能把「清空数据前那份保险」删光。
    const floor = Math.max(1, keep);
    while (rows.length > floor) {
      const oldest = rows.shift();
      if (oldest === undefined) break;
      await rm(oldest.path, { force: true }).catch(() => undefined);
      await requireStore().delete(oldest.id);
      removed += 1;
    }
    return { removed, remaining: rows.length };
  }

  async function pruneDaily(keep = DAILY_KEEP): Promise<{ removed: number; remaining: number }> {
    return pruneKind('daily', keep);
  }

  return {
    async create(input) {
      const kind = (input.kind ?? 'manual') as BackupKind;
      if (!BACKUP_KINDS.includes(kind)) {
        throw validationError('kind 必须是 manual/daily/pre_upgrade/pre_delete');
      }
      if (input.encrypt === true && (input.passphrase === undefined || input.passphrase.trim() === '')) {
        throw validationError('加密备份必须提供非空 passphrase');
      }
      const result = await dump({
        databaseUrl: config.databaseUrl,
        outDir: join(config.dataDir, 'backups'),
        kind,
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.encrypt === true ? { encrypt: true, passphrase: input.passphrase ?? '' } : {}),
      });
      const record = await requireStore().record({
        path: result.path,
        sizeBytes: result.sizeBytes,
        kind: result.kind,
        schemaVersion: 1,
        encrypted: input.encrypt === true,
        sha256: result.sha256,
        ...(input.now === undefined ? {} : { createdAt: input.now }),
      });
      // 每创建一份就按该类保留策略清理一次，不再只有 daily 有上限。
      await pruneKind(kind);
      logger.info('备份完成', { kind, sizeBytes: record.sizeBytes, encrypted: record.encrypted });
      return view(record);
    },

    async list() {
      const items = await requireStore().list(50);
      return { items: items.map(view) };
    },

    async restore(input) {
      const backupId = input.backupId ?? '';
      if (backupId === '') throw validationError('backupId 必传');
      const record = await requireStore().get(backupId);
      if (record === null) throw notFoundError(`备份 ${backupId} 不存在`);

      if (record.sha256 !== null) {
        const actual = await sha256File(record.path).catch(() => null);
        if (actual === null) throw new ApiError(409, 'E_BACKUP_MISSING', '备份文件不存在或不可读');
        if (actual !== record.sha256) {
          throw new ApiError(409, 'E_BACKUP_CHECKSUM', '备份文件校验失败（sha256 不一致），已拒绝恢复');
        }
      }

      // 备份数据会把 backups 表回滚到 dump 时点；先记下当前账本，恢复后写回。
      const history = await requireStore().list(500).catch(() => []);
      try {
        const result = await restore({
          dumpPath: record.path,
          targetUrl: config.databaseUrl,
          clean: true,
          terminateConnections: true,
          ...(record.encrypted ? { passphrase: input.passphrase ?? '' } : {}),
        });
        // pg_terminate_backend 会连应用自身 pool 的 idle 连接一起杀掉；
        // 先验活再回写。失败不能静默吞掉——账本停在 dump 时点会让恢复之后
        // 新建的备份记录「查无此条」，用户却以为一切正常。
        let ledgerRestored = true;
        try {
          if (pool !== null) await pool.query('SELECT 1');
          await requireStore().restoreRows(history);
        } catch (ledgerError) {
          ledgerRestored = false;
          logger.warn('备份账本回写失败：恢复已完成，但之后新建的备份记录可能查不到', {
            err: (ledgerError as Error).message,
          });
        }
        if (pool !== null) {
          await pool
            .query(
              `INSERT INTO audit_log (actor, action, target, detail_json)
               VALUES ('user', 'db_restore', $1, $2::jsonb)`,
              [backupId, JSON.stringify({ kind: record.kind, terminated: result.terminated })],
            )
            .catch(() => undefined);
        }
        return {
          restored: true,
          backupId,
          database: result.database,
          terminatedConnections: result.terminated,
          ledgerRestored,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/解密|口令/.test(message)) {
          throw new ApiError(422, 'E_BACKUP_DECRYPT', '备份解密失败：口令错误或文件被篡改（原库未改动）');
        }
        if (/E_BACKUP_/.test(message)) throw error;
        throw new ApiError(500, 'E_BACKUP_RESTORE_FAILED', `恢复失败：${message}`);
      }
    },

    async purgeAll(input) {
      if (input.confirm !== '清空') {
        throw validationError('全库清空前必须确认：confirm = "清空"');
      }
      const backup = await this.create({ kind: 'pre_delete', label: 'full-db' });
      if (pool === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：无法清空');
      const tables = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`,
      );
      const names = tables.rows
        .map((row) => row.table_name)
        .filter((name) => !LEDGER_TABLES.has(name));
      if (names.length === 0) return { purged: 0, backupId: backup.id };
      await pool.query(`TRUNCATE ${names.map((name) => `"${name}"`).join(', ')} CASCADE`);
      return { purged: names.length, backupId: backup.id };
    },

    pruneDaily,
  };
}
