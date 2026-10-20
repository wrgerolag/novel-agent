/**
 * migrator 纯逻辑单测（checksum / 排序 / 篡改检测口径）。
 * 真实迁移执行（事务、账本）归 S1-DATA-01/QA-01 的集成层。
 */
import { describe, expect, it } from 'vitest';
import { computeChecksum, sortMigrationIds } from './migrator';

describe('computeChecksum', () => {
  it('同内容同值，异内容异值', () => {
    expect(computeChecksum('CREATE EXTENSION vector;')).toBe(
      computeChecksum('CREATE EXTENSION vector;'),
    );
    expect(computeChecksum('a')).not.toBe(computeChecksum('b'));
  });
  it('sha256 十六进制 64 位', () => {
    expect(computeChecksum('x')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('sortMigrationIds', () => {
  it('按文件名排序（执行序）', () => {
    expect(
      sortMigrationIds(['0001_init.sql', '0000_extensions.sql', '0002_vec.sql']),
    ).toEqual(['0000_extensions.sql', '0001_init.sql', '0002_vec.sql']);
  });
});
