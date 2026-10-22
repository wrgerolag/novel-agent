/**
 * S2-DATA-01 ①：每日备份保留 7 份且 FIFO（文件与 backups 行同步删除，误差 0）。
 * 用注入的 dump 替身 + FakeClock 推进日期；账本走真库。
 */
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBackupStore, sha256File } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBackupRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('backup-retention', 'error');

let db: TestDb;
let dataDir = '';

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-retention-'));
});

afterAll(async () => {
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('每日备份 FIFO（保留 7 份）', () => {
  it('第 8 天最旧文件与 backups 行同时删除，剩余 7 份', async () => {
    let seq = 0;
    const runtime = createBackupRuntime({
      config: { ...loadConfig(), dataDir, databaseUrl: 'postgres://u:p@127.0.0.1:5433/novel_agent_test' },
      logger,
      pool: db.pool,
      dump: async (options) => {
        seq += 1;
        const path = join(dataDir, `daily-day${String(seq)}.dump`);
        await writeFile(path, `dump-${String(seq)}`);
        return {
          path,
          sizeBytes: 6,
          sha256: await sha256File(path),
          kind: options.kind,
          database: 'novel_agent_test',
        };
      },
    });

    const paths: string[] = [];
    for (let day = 1; day <= 8; day += 1) {
      const record = (await runtime.create({
        kind: 'daily',
        now: new Date(Date.UTC(2026, 9, day, 3, 0, 0)),
      })) as { path: string };
      paths.push(record.path);
    }

    const store = createBackupStore(db.pool);
    const daily = await store.listByKind('daily');
    expect(daily).toHaveLength(7);
    // 最旧（第 1 天）文件与行都被删
    expect(existsSync(paths[0] as string)).toBe(false);
    expect(daily.some((row) => row.path === paths[0])).toBe(false);
    // 第 2–8 天都在
    for (const path of paths.slice(1)) {
      expect(existsSync(path)).toBe(true);
      expect(daily.some((row) => row.path === path)).toBe(true);
    }
    // 顺序：created_at 升序 = 第 2..8 天
    expect(daily.map((row) => row.path)).toEqual(paths.slice(1));
  });
});
