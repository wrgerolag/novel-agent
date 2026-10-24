/**
 * 每日备份保留策略（7.3 的「连续跑 3 天」替补验证）。
 *
 * 等不了 72 小时，就把 10 天压缩成 10 次调用：用注入的 dump 写真实文件、
 * 用 `now` 伪造账本时间，验证 FIFO 只留 7 份、最旧的文件真的被删、
 * 且 `pre_upgrade` 不参与 daily 的保留计算。
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DumpOptions, DumpResult } from '@novel/storage';

import { createBackupRuntime, type BackupRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('backup-retention-it', 'error');

let db: TestDb;
let runtime: BackupRuntime;
let dataDir = '';
const createdFiles: string[] = [];

async function fakeDump(options: DumpOptions): Promise<DumpResult> {
  await mkdir(options.outDir, { recursive: true });
  const path = join(options.outDir, `fake-${String(createdFiles.length)}.dump`);
  await writeFile(path, 'backup', 'utf8');
  createdFiles.push(path);
  return {
    path,
    sizeBytes: 6,
    sha256: 'a'.repeat(64),
    kind: options.kind,
    database: 'novel_agent',
  };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-backup-retention-'));
  runtime = createBackupRuntime({
    config: { ...loadConfig(), dataDir },
    logger,
    pool: db.pool as never,
    dump: fakeDump,
  });
});

afterAll(async () => {
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('批次 7.3 每日备份 FIFO', () => {
  it('连续 10 天只留 7 份，最旧文件被删除，pre_upgrade 不受影响', async () => {
    const base = new Date('2026-10-01T03:00:00Z');
    const preUpgrade = await runtime.create({
      kind: 'pre_upgrade',
      label: '升级前',
      now: new Date('2026-09-30T03:00:00Z'),
    });
    const prePath = String(preUpgrade.path);

    for (let day = 0; day < 10; day += 1) {
      const now = new Date(base.getTime() + day * 86_400_000);
      await runtime.create({ kind: 'daily', label: '每日自动备份', now });
    }

    const { items } = await runtime.list();
    const daily = items.filter((item) => item.kind === 'daily');
    expect(daily).toHaveLength(7);
    // 保留的是最近 7 天（10-04 ~ 10-10）
    const keptDates = daily.map((item) => String(item.createdAt).slice(0, 10)).sort();
    expect(keptDates).toEqual([
      '2026-10-04',
      '2026-10-05',
      '2026-10-06',
      '2026-10-07',
      '2026-10-08',
      '2026-10-09',
      '2026-10-10',
    ]);
    // 最旧三份的文件真的被删了（账本与磁盘同步）
    expect(existsSync(createdFiles[1] as string)).toBe(false); // 10-01
    expect(existsSync(createdFiles[2] as string)).toBe(false); // 10-02
    expect(existsSync(createdFiles[3] as string)).toBe(false); // 10-03
    expect(existsSync(createdFiles[10] as string)).toBe(true); // 10-10
    // pre_upgrade 不参与 FIFO
    expect(items.some((item) => item.kind === 'pre_upgrade')).toBe(true);
    expect(existsSync(prePath)).toBe(true);
  }, 30_000);
});
