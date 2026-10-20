#!/usr/bin/env tsx
/**
 * ops/db-migrate —— 执行迁移（§5.4 / EX-14）。
 *
 * 行为：
 * - 空库：直接建（0000_extensions → 0001_schema_v1）
 * - 已有 schema 且有待执行迁移：**先 pg_dump -Fc 备份到 data/backups/，再迁移**（不可跳过）
 * - 校验和不一致（迁移文件被改）→ 抛错退出 1（与启动拒绝同口径）
 * - 库内 schema_version 高于代码 → 抛错退出 1（防降级安装）
 *
 * 用法：pnpm db:migrate [--target=dev|test|e2e]
 */
'use strict';

import { join } from 'node:path';
import { loadConfig } from '@novel/server';
import { createPgPool, dumpDatabase, MIGRATIONS_DIR, runMigrations } from '@novel/storage';
import type { PgPool } from '@novel/storage';
import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

/** 迁移前的库内版本（备份行需要记录「迁移前状态」，失败回滚时才知道退到哪）。 */
async function readSchemaVersion(pool: PgPool): Promise<number> {
  try {
    const result = await pool.query<{ value: string }>(
      "SELECT value FROM schema_meta WHERE key = 'schema_version'",
    );
    return Number.parseInt(result.rows[0]?.value ?? '0', 10);
  } catch {
    return 0;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const target = parseTarget(process.argv.slice(2), 'dev');
  const url = resolveTargetUrl(config, target);
  const pool = createPgPool(url);

  try {
    const versionBefore = await readSchemaVersion(pool);

    const report = await runMigrations(pool, MIGRATIONS_DIR, config.version, {
      beforeUpgrade: async (pending) => {
        const dump = await dumpDatabase({
          databaseUrl: url,
          outDir: join(config.dataDir, 'backups'),
          kind: 'pre_upgrade',
          label: `${pending.at(-1)?.replace(/\.sql$/, '') ?? 'migrate'}-from-v${versionBefore}`,
        });
        await pool
          .query(
            `INSERT INTO backups (path, size_bytes, kind, schema_version, encrypted, sha256)
             VALUES ($1, $2, 'pre_upgrade', $3, false, $4)`,
            [dump.path, dump.sizeBytes, versionBefore, dump.sha256],
          )
          .catch(() => undefined); // 0001 之前 backups 表不存在，属正常
        process.stderr.write(`升级前备份：${dump.path}（${dump.sizeBytes} bytes）\n`);
      },
    });

    process.stdout.write(
      `${JSON.stringify(
        { target, database: targetDatabaseName(target), versionBefore, ...report },
        null,
        2,
      )}\n`,
    );
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`db-migrate 失败：${(error as Error).message}\n`);
  process.exit(1);
});
