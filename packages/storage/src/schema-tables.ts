/**
 * 迁移表集合的读取与比对（审查 S-10）。
 *
 * 纯文件/纯函数部分放在 storage 包里，`ops/schema-drift.ts` 只负责连库与打印，
 * 这样「表集合从迁移里怎么算」可以被单测覆盖，不必起数据库。
 */
'use strict';

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LEDGER_TABLE } from './schema-meta';

/** 从迁移 SQL 里抽 `CREATE TABLE [IF NOT EXISTS] name` 的表名（含账本表，去重排序）。 */
export async function readMigrationTableNames(dir: string): Promise<string[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
  const names = new Set<string>([LEDGER_TABLE]);
  for (const file of files) {
    const sql = await readFile(join(dir, file), 'utf8');
    for (const match of sql.matchAll(
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?/giu,
    )) {
      names.add(match[1] as string);
    }
  }
  return [...names].sort();
}

/** 从 SQL 文本里抽表名（测试与静态分析用；不读文件）。 */
export function tableNamesInSql(sql: string): string[] {
  const names = new Set<string>();
  for (const match of sql.matchAll(
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?/giu,
  )) {
    names.add(match[1] as string);
  }
  return [...names].sort();
}

export interface SchemaDriftReport {
  readonly expected: number;
  readonly actual: number;
  /** 迁移里有、库里没有。 */
  readonly missingInDb: readonly string[];
  /** 库里有、迁移里没有（手工建表或历史遗留）。 */
  readonly extraInDb: readonly string[];
  readonly pass: boolean;
}

export function diffSchemaTables(
  expected: readonly string[],
  actual: readonly string[],
): SchemaDriftReport {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missingInDb = expected.filter((name) => !actualSet.has(name));
  const extraInDb = actual.filter((name) => !expectedSet.has(name));
  return {
    expected: expected.length,
    actual: actual.length,
    missingInDb,
    extraInDb,
    pass: missingInDb.length === 0 && extraInDb.length === 0,
  };
}
