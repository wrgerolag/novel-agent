#!/usr/bin/env tsx
/**
 * ops/schema-drift —— 迁移 SQL 与实际库的**表集合**比对（审查 S-10）。
 *
 * 为什么不是只看表数：数字相等不代表集合相等（删一张、加一张会互相抵消）。
 * 这里做双向差集：
 * - 迁移里 `CREATE TABLE` 的表名集合 vs `information_schema.tables`（public schema）；
 * - 输出「库里有、迁移没有」（手工建表/遗留）与「迁移有、库里没有」（漏执行/被删）。
 *
 * 只读，不改任何数据。默认连 development 库；`--target=test` 走测试库。
 *
 * 用法：pnpm db:schema-drift [--json] [--target=dev|test]
 */
'use strict';

import { loadConfig } from '@novel/server';
import {
  createPgPool,
  diffSchemaTables,
  MIGRATIONS_DIR,
  readMigrationTableNames,
  type PgPool,
} from '@novel/storage';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

async function actualTableNames(pool: PgPool): Promise<string[]> {
  const result = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );
  return result.rows.map((row) => row.table_name);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  try {
    const expected = await readMigrationTableNames(MIGRATIONS_DIR);
    const actual = await actualTableNames(pool);
    const report = diffSchemaTables(expected, actual);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ target, ...report }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `迁移表 ${String(report.expected)} / 库内表 ${String(report.actual)} → ${report.pass ? '一致' : '有漂移'}\n`,
      );
      if (report.missingInDb.length > 0) {
        process.stdout.write(`  库里缺少：${report.missingInDb.join(', ')}\n`);
      }
      if (report.extraInDb.length > 0) {
        process.stdout.write(`  库里多出：${report.extraInDb.join(', ')}\n`);
      }
    }
    process.exitCode = report.pass ? 0 : 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`schema-drift 失败：${(error as Error).message}\n`);
  process.exit(1);
});
