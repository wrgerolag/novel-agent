/**
 * 表集合读取与比对（审查 S-10）：数字相等但集合不同必须被判为漂移。
 */
'use strict';

import { describe, expect, it } from 'vitest';
import { diffSchemaTables, tableNamesInSql } from './schema-tables';
import { readMigrationTableNames } from './schema-tables';
import { MIGRATIONS_DIR } from './migrator';
import { EXPECTED_TABLE_COUNT } from './schema-meta';

describe('schema 表集合', () => {
  it('从 SQL 抽表名：支持 IF NOT EXISTS / 引号 / 多行', () => {
    const sql = [
      'CREATE TABLE IF NOT EXISTS works (id uuid);',
      'create table "chapters" (id uuid);',
      'CREATE TABLE task_steps(',
      '  id uuid',
      ');',
    ].join('\n');
    expect(tableNamesInSql(sql)).toEqual(['chapters', 'task_steps', 'works']);
  });

  it('迁移文件里的表名数量与单一常量一致（加表必须改常量）', async () => {
    const names = await readMigrationTableNames(MIGRATIONS_DIR);
    expect(names.length).toBe(EXPECTED_TABLE_COUNT);
  });

  it('数量相同但集合不同也算漂移', () => {
    const report = diffSchemaTables(['a', 'b'], ['a', 'c']);
    expect(report.pass).toBe(false);
    expect(report.missingInDb).toEqual(['b']);
    expect(report.extraInDb).toEqual(['c']);
  });
});
