/**
 * 迁移器新逻辑单测（不连库）：no-transaction 标记、迁移目录清单、备份文件名与红线守卫。
 */
import { describe, expect, it } from 'vitest';
import { loadMigrationFiles, isNoTransaction, MIGRATIONS_DIR, SCHEMA_VERSION } from './migrator';
import { assertBackupableDatabase, backupFileName } from './backup';

describe('isNoTransaction（§5.4-3④）', () => {
  it('识别文件头标记（含前导空行）', () => {
    expect(isNoTransaction('-- migrate:no-transaction\nCREATE INDEX CONCURRENTLY ...')).toBe(true);
    expect(isNoTransaction('\n\n  --   migrate: no-transaction\nSELECT 1')).toBe(true);
    expect(isNoTransaction('-- migrate:transaction\nSELECT 1')).toBe(false);
    expect(isNoTransaction('SELECT 1; -- migrate:no-transaction')).toBe(false);
  });
});

describe('迁移目录清单', () => {
  it('0000_extensions 必须最先，0001_schema_v1 紧随；全部走事务（无 no-transaction 标记）', async () => {
    const files = await loadMigrationFiles(MIGRATIONS_DIR);
    // 不断言完整清单（新增迁移是常态），只钉住顺序不变量与 checksum 形态
    expect(files[0]?.id).toBe('0000_extensions.sql');
    expect(files[1]?.id).toBe('0001_schema_v1.sql');
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files.every((f) => f.noTransaction === false)).toBe(true);
    expect(files.every((f) => /^[0-9a-f]{64}$/.test(f.checksum))).toBe(true);
  });

  it('0000 只建扩展，0001 建业务表（职责不混）', async () => {
    const files = await loadMigrationFiles(MIGRATIONS_DIR);
    const ext = files.find((f) => f.id === '0000_extensions.sql');
    const schema = files.find((f) => f.id === '0001_schema_v1.sql');
    expect(ext?.sql).toMatch(/CREATE EXTENSION IF NOT EXISTS vector/);
    expect(ext?.sql).not.toMatch(/CREATE TABLE/);
    expect(schema?.sql).toMatch(/CREATE TABLE IF NOT EXISTS works/);
    expect(schema?.sql).not.toMatch(/CREATE EXTENSION/);
  });

  it('代码期望版本 = 1（与 0001_schema_v1 对应）', () => {
    expect(SCHEMA_VERSION).toBe(1);
  });
});

describe('备份红线守卫', () => {
  it('放行本项目三库', () => {
    for (const db of ['novel_agent', 'novel_agent_test', 'novel_agent_e2e']) {
      expect(assertBackupableDatabase(`postgres://u:p@127.0.0.1:5432/${db}`)).toBe(db);
    }
  });

  it('拒绝受保护库与未纳管库', () => {
    for (const db of ['postgres', 'template0', 'llm_helper', 'ashare_fund', 'ashare_fund_test']) {
      expect(() => assertBackupableDatabase(`postgres://u:p@127.0.0.1:5432/${db}`)).toThrow(/拒绝/);
    }
    expect(() => assertBackupableDatabase('postgres://u:p@127.0.0.1:5432/findwork')).toThrow(
      /novel_agent\*/,
    );
  });

  it('备份文件名：kind 前缀 + 无 Windows 非法字符', () => {
    const name = backupFileName('pre_upgrade', new Date('2026-10-20T12:34:56.789Z'), '0001_schema_v1');
    expect(name).toBe('pre_upgrade-2026-10-20T12-34-56-789Z-0001_schema_v1.dump');
    expect(name).not.toMatch(/[:]/);
  });
});
