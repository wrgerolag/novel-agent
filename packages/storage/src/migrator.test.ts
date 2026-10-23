/**
 * migrator 纯逻辑单测（checksum / 排序 / 篡改检测口径）。
 * 真实迁移执行（事务、账本）归 S1-DATA-01/QA-01 的集成层。
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeChecksum, loadMigrationFiles, sortMigrationIds } from './migrator';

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

describe('迁移目录缺失时不得静默返回空列表', () => {
  it('目录不存在 → 抛错（否则打包后路径不对会变成空库却报「迁移完成」）', async () => {
    await expect(loadMigrationFiles(join(tmpdir(), 'novel-no-such-migrations-dir'))).rejects.toThrow(
      /迁移目录不存在/u,
    );
  });

  it('目录存在但没有 .sql → 抛错', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'novel-empty-migrations-'));
    try {
      await expect(loadMigrationFiles(dir)).rejects.toThrow(/迁移目录为空/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
