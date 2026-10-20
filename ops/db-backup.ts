#!/usr/bin/env tsx
/**
 * ops/db-backup —— 手动备份（FR-17）。
 *
 * 产物：`data/backups/manual-{时间戳}.dump`（pg_dump -Fc），并在 backups 表登记
 * （path / size / sha256 / kind / schema_version），供「从备份恢复」列出。
 *
 * 用法：pnpm db:backup [--target=dev|test|e2e]
 */
'use strict';

import { join } from 'node:path';
import { loadConfig } from '@novel/server';
import { createPgPool, dumpDatabase } from '@novel/storage';
import type { PgPool } from '@novel/storage';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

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
    const schemaVersion = await readSchemaVersion(pool);
    const dump = await dumpDatabase({
      databaseUrl: url,
      outDir: join(config.dataDir, 'backups'),
      kind: 'manual',
    });
    await pool
      .query(
        `INSERT INTO backups (path, size_bytes, kind, schema_version, encrypted, sha256)
         VALUES ($1, $2, 'manual', $3, false, $4)`,
        [dump.path, dump.sizeBytes, schemaVersion, dump.sha256],
      )
      .catch(() => undefined); // 未迁移的库没有 backups 表

    process.stdout.write(`${JSON.stringify({ target, ...dump }, null, 2)}\n`);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`db-backup 失败：${(error as Error).message}\n`);
  process.exit(1);
});
