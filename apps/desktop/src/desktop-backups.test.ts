/**
 * 升级前备份轮转测试。
 *
 * 这一段的失败模式是「误删用户的备份」，所以断言的重点不是删了多少，
 * 而是**没删不该删的**：形状不符的名字、别的 kind、目录、以及最新的那两份。
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { planPreUpgradePrune, PRE_UPGRADE_KEEP, prunePreUpgradeBackups } from './desktop-backups';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'novel-desktop-backups-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 定宽 ISO 时间戳（`main.ts` 的 stamp 口径：`:` 与 `.` 都换成 `-`）。 */
function dumpName(iso: string): string {
  return `pre_upgrade-${iso.replace(/[:.]/gu, '-')}.dump`;
}

const T1 = dumpName('2026-10-20T08:00:00.000Z');
const T2 = dumpName('2026-10-21T08:00:00.000Z');
const T3 = dumpName('2026-10-22T08:00:00.000Z');
const T4 = dumpName('2026-10-23T08:00:00.000Z');

describe('planPreUpgradePrune', () => {
  it('默认保留最近 2 份，删的是更旧的那些', () => {
    expect(PRE_UPGRADE_KEEP).toBe(2);
    expect(planPreUpgradePrune([T1, T2, T3, T4])).toEqual([T2, T1].sort().reverse());
  });

  it('输入乱序也按时间序判', () => {
    expect(planPreUpgradePrune([T4, T1, T3, T2], 1)).toEqual([T3, T2, T1]);
  });

  it('不超过保留数时什么都不删', () => {
    expect(planPreUpgradePrune([T3, T4])).toEqual([]);
    expect(planPreUpgradePrune([])).toEqual([]);
  });

  it('keep=0 是全清（留给「我自己不要这些了」的显式路径）', () => {
    expect(planPreUpgradePrune([T1, T2], 0).sort()).toEqual([T1, T2].sort());
  });

  it('形状不符的名字一律不动——宁可少删，不可误删', () => {
    const others = [
      'manual-2026-10-23.dump',
      'daily-2026-10-23.dump',
      'pre_delete-2026-10-23T08-00-00-000Z.dump',
      // 前缀对但时间戳形状不符（用户改过名 / 别的实现写的格式）
      'pre_upgrade-2026-10-23T08-00-00.dump',
      'pre_upgrade-2026-10-23T08-00-00-000Z.dump.enc',
      'pre_upgrade-old.dump',
      'notes.txt',
    ];
    expect(planPreUpgradePrune([...others, T1, T2, T3], 2)).toEqual([T1]);
  });
});

describe('prunePreUpgradeBackups', () => {
  it('真删：留下最新两份，释放字节数按实际体积计', () => {
    const dir = tempDir();
    const sizes: Record<string, number> = { [T1]: 1000, [T2]: 2000, [T3]: 3000, [T4]: 4000 };
    for (const [name, size] of Object.entries(sizes)) {
      writeFileSync(join(dir, name), 'x'.repeat(size), 'utf8');
    }
    const result = prunePreUpgradeBackups(dir);
    expect(result.removed).toEqual([T2, T1].sort());
    expect(result.kept).toEqual([T3, T4]);
    expect(result.freedBytes).toBe(3000);
    expect(statSync(join(dir, T4)).size).toBe(4000);
    expect(() => statSync(join(dir, T1))).toThrow();
  });

  it('别的 kind 的备份原地不动', () => {
    const dir = tempDir();
    const other = 'manual-2026-10-19T01-00-00-000Z.dump';
    writeFileSync(join(dir, other), 'keep me', 'utf8');
    writeFileSync(join(dir, T1), 'a', 'utf8');
    writeFileSync(join(dir, T2), 'b', 'utf8');
    writeFileSync(join(dir, T3), 'c', 'utf8');
    prunePreUpgradeBackups(dir);
    expect(readFileSync(join(dir, other), 'utf8')).toBe('keep me');
  });

  it('同名目录不被删除', () => {
    const dir = tempDir();
    mkdirSync(join(dir, T1));
    writeFileSync(join(dir, T2), 'a', 'utf8');
    writeFileSync(join(dir, T3), 'b', 'utf8');
    writeFileSync(join(dir, T4), 'c', 'utf8');
    const result = prunePreUpgradeBackups(dir);
    expect(result.removed).not.toContain(T1);
    expect(statSync(join(dir, T1)).isDirectory()).toBe(true);
  });

  it('目录不存在按无事发生处理（首启前 backups/ 还没建）', () => {
    expect(prunePreUpgradeBackups(join(tempDir(), 'nope'))).toEqual({
      removed: [],
      freedBytes: 0,
      kept: [],
    });
  });

  it('轮转结果可复算：再跑一次不重复删、不报错', () => {
    const dir = tempDir();
    for (const name of [T1, T2, T3]) writeFileSync(join(dir, name), 'x', 'utf8');
    expect(prunePreUpgradeBackups(dir).removed).toEqual([T1]);
    expect(prunePreUpgradeBackups(dir).removed).toEqual([]);
  });
});
