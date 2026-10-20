#!/usr/bin/env tsx
/**
 * ops/reindex-vectors —— 维度不一致闸门（S1-INF-03 验收⑤；全量重算归 S2，ADR-05）。
 *
 * - 读 schema_meta.vector_dim（哨兵）与 chunk_vec.embedding 列的实际维度
 * - **不一致 → 明确拒绝**（退出码 2）：换嵌入模型/维度时必须先迁移，禁止带着
 *   两种维度混库（检索会静默塌召回，§11 检索降级三档明确不允许静默）
 * - 一致 → 报告「维度一致」，全量重算 + REINDEX 执行留给 S2（ADR-05）
 *
 * 用法：pnpm ops:reindex-vectors
 */
'use strict';

import { createPgPool, type PgPool } from '@novel/storage';
import { loadConfig } from '@novel/server';
import { MANAGED_DATABASES } from './lib/db-allowlist';
import { judgeDimensions, type DimensionSnapshot } from './lib/vector-dim';

/** 从 DATABASE_URL 解析库名（仅用于展示与守卫）。 */
function dbNameOf(url: string): string {
  return new URL(url).pathname.replace(/^\//, '');
}

interface SnapshotWithModel extends DimensionSnapshot {
  readonly modelDim: number | null;
}

async function readSnapshot(pool: PgPool): Promise<SnapshotWithModel> {
  const sentinel = await pool
    .query<{ value: string | null }>("SELECT value FROM schema_meta WHERE key = 'vector_dim'")
    .then((r) => r.rows[0]?.value ?? null)
    .catch(() => null);
  const column = await pool
    .query<{ atttypmod: number }>(
      `SELECT a.atttypmod FROM pg_attribute a
       JOIN pg_class c ON a.attrelid = c.oid
       WHERE c.relname = 'chunk_vec' AND a.attname = 'embedding'`,
    )
    .then((r) => r.rows[0]?.atttypmod ?? null)
    .catch(() => null);
  const model = await pool
    .query<{ dim: number | null }>(`SELECT (capabilities_json->>'dim')::int AS dim FROM model_configs LIMIT 1`)
    .then((r) => r.rows[0]?.dim ?? null)
    .catch(() => null);
  return {
    sentinelDim: sentinel === null ? null : Number(sentinel),
    columnDim: column,
    modelDim: model,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const dbName = dbNameOf(config.databaseUrl);
  if (!MANAGED_DATABASES.includes(dbName as never)) {
    process.stderr.write(
      `拒绝对非纳管库 ${dbName} 执行 reindex（白名单：${MANAGED_DATABASES.join(', ')}）\n`,
    );
    process.exit(2);
  }

  const pool = createPgPool(config.databaseUrl);
  try {
    await pool.query('SELECT 1');
  } catch (error) {
    process.stderr.write(`novel_agent 不可达：${(error as Error).message}——请先执行 pnpm db:init\n`);
    process.exit(2);
  }

  const snapshot = await readSnapshot(pool);
  await pool.end().catch(() => undefined);

  const verdict = judgeDimensions(snapshot);
  if (!verdict.ok) {
    process.stderr.write(`拒绝重建索引：${verdict.reason}\n`);
    process.exit(2);
  }

  const report = {
    ok: true,
    db: dbName,
    sentinelDim: snapshot.sentinelDim,
    columnDim: snapshot.columnDim,
    modelDim: snapshot.modelDim,
    note: '维度一致；全量重算 + REINDEX 执行归 S2（ADR-05）',
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(0);
}

void main().catch((error: unknown) => {
  process.stderr.write(`reindex-vectors 失败：${(error as Error).message}\n`);
  process.exit(1);
});
