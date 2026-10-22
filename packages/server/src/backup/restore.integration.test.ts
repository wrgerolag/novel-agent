/**
 * S2-DATA-01 ②③④：真实 pg_dump/pg_restore 恢复、加密包、活动连接自动踢除。
 *
 * 用**独立数据库**（novel_agent_bak_*）避免与并行测试 schema 冲突；测完 DROP。
 * 红线：只碰 novel_agent* 库（`assertBackupableDatabase` 守卫）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, Pool } from 'pg';
import { MIGRATIONS_DIR, runMigrations } from '@novel/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBackupRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('backup-restore', 'error');

function testBaseUrl(): string {
  let dir = process.cwd();
  const LF = String.fromCharCode(10);
  while (true) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) {
      const env = readFileSync(candidate, 'utf8');
      const marker = 'DATABASE_URL_TEST=';
      const at = env.indexOf(marker);
      if (at < 0) throw new Error('.env 缺少 DATABASE_URL_TEST');
      return (env.slice(at + marker.length).split(LF)[0] ?? '').trim();
    }
    const parent = join(dir, '..');
    if (parent === dir) throw new Error('找不到仓库根 .env');
    dir = parent;
  }
}

const DB_NAME = `novel_agent_bak_${Date.now().toString(36)}`;
let admin: Client;
let pool: Pool;
let dataDir = '';
let childUrl = '';
let runtime: ReturnType<typeof createBackupRuntime>;
let backupId = '';
let baseline = { chapters: 0, versions: 0, usage: 0 };

const counts = async (): Promise<typeof baseline> => {
  const rows = await pool.query<{ chapters: number; versions: number; usage: number }>(
    `SELECT (SELECT count(*)::int FROM chapters) AS chapters,
            (SELECT count(*)::int FROM chapter_versions) AS versions,
            (SELECT count(*)::int FROM usage_ledger) AS usage`,
  );
  return rows.rows[0] as typeof baseline;
};

beforeAll(async () => {
  const baseUrl = testBaseUrl();
  admin = new Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${DB_NAME}"`);
  const url = new URL(baseUrl);
  url.pathname = `/${DB_NAME}`;
  childUrl = url.toString();

  pool = new Pool({ connectionString: childUrl, max: 4 });
  // 恢复时会主动踢连接（57P01）；测试里吞掉 idle client 的 error 事件，避免 uncaught。
  pool.on('error', () => undefined);
  await runMigrations(pool, MIGRATIONS_DIR, 'test');
  await pool.query(`INSERT INTO works (title, genre) VALUES ('备份恢复作品', '悬疑')`);
  const work = await pool.query<{ id: string }>('SELECT id FROM works LIMIT 1');
  for (let no = 1; no <= 3; no += 1) {
    const chapter = await pool.query<{ id: string }>(
      `INSERT INTO chapters (work_id, chapter_no, title, status) VALUES ($1, $2, $3, 'draft') RETURNING id`,
      [work.rows[0]?.id, no, `第${String(no)}章`],
    );
    const version = await pool.query<{ id: string }>(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, $2, $3, 'import') RETURNING id`,
      [chapter.rows[0]?.id, `第${String(no)}章正文`, 10],
    );
    await pool.query('UPDATE chapters SET current_version_id = $2 WHERE id = $1', [
      chapter.rows[0]?.id,
      version.rows[0]?.id,
    ]);
  }
  await pool.query(
    `INSERT INTO usage_ledger (work_id, role, tokens_in, tokens_out, cost_micro)
     VALUES ($1, 'writer', 100, 50, 1000), ($1, 'memory', 20, 10, 200)`,
    [work.rows[0]?.id],
  );

  dataDir = await mkdtemp(join(tmpdir(), 'novel-backup-it-'));
  runtime = createBackupRuntime({
    config: { ...loadConfig(), dataDir, databaseUrl: childUrl },
    logger,
    pool: pool as never,
  });
  baseline = await counts();
});

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  if (admin !== undefined) {
    await admin.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
  if (dataDir !== '') await rm(dataDir, { recursive: true, force: true });
});

describe('S2-DATA-01 备份恢复', () => {
  it('② 不加密备份可完整恢复：删 3 章后 restore，章节/版本/用量行数一致', async () => {
    const created = (await runtime.create({ kind: 'manual' })) as { id: string; path: string };
    backupId = created.id;
    expect(existsSync(created.path)).toBe(true);

    await pool.query('DELETE FROM chapters');
    await pool.query('DELETE FROM usage_ledger');
    expect((await counts()).chapters).toBe(0);

    const restored = (await runtime.restore({ backupId })) as {
      restored: boolean;
      terminatedConnections: number;
    };
    expect(restored.restored).toBe(true);
    expect(await counts()).toEqual(baseline);
  });

  it('④/EX-25 恢复时并发 5 个连接被踢；已完成章/版本/计费不变且无重复', async () => {
    // 并发 5 个目标库连接（模拟服务/多客户端占锁）
    const holders: Client[] = [];
    for (let index = 0; index < 5; index += 1) {
      const holder = new Client({ connectionString: childUrl });
      holder.on('error', () => undefined);
      await holder.connect();
      await holder.query('SELECT 1');
      holders.push(holder);
    }

    // 另一个库（测试主库）的连接与连接数，恢复后应完全不受影响
    const baseUrl = testBaseUrl();
    const other = new Client({ connectionString: baseUrl });
    await other.connect();
    const otherConnections = async (): Promise<number> => {
      const row = await other.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()',
      );
      return row.rows[0]?.n ?? -1;
    };
    const otherBefore = await otherConnections();

    const snapshot = await counts();
    await pool.query("UPDATE works SET title = '被破坏'");
    const restored = (await runtime.restore({ backupId })) as { terminatedConnections: number };
    expect(restored.terminatedConnections).toBeGreaterThanOrEqual(5);

    const row = await pool.query<{ title: string }>('SELECT title FROM works LIMIT 1');
    expect(row.rows[0]?.title).toBe('备份恢复作品');
    // 非计划终止断言三件套：已完成章数不变、无重复版本、usage_ledger 无重复计费
    expect(await counts()).toEqual(snapshot);
    const duplicates = await pool.query<{ versions: number; billing: number }>(
      `SELECT (SELECT COALESCE(SUM(n - 1), 0)::int FROM (
                 SELECT count(*)::int AS n FROM chapter_versions GROUP BY chapter_id, version_no HAVING count(*) > 1) v) AS versions,
              (SELECT COALESCE(SUM(n - 1), 0)::int FROM (
                 SELECT count(*)::int AS n FROM usage_ledger WHERE generation_id IS NOT NULL
                  GROUP BY generation_id HAVING count(*) > 1) u) AS billing`,
    );
    expect(duplicates.rows[0]).toEqual({ versions: 0, billing: 0 });

    // 5 个 holder 均已被踢 → 查询失败；other（其他库）仍可查询且连接数不变
    for (const holder of holders) {
      await expect(holder.query('SELECT 1')).rejects.toThrow();
      await holder.end().catch(() => undefined);
    }
    await expect(other.query('SELECT 1')).resolves.toBeDefined();
    expect(await otherConnections()).toBe(otherBefore);
    await other.end().catch(() => undefined);
  });

  it('⑤ 全库清空前自动备份：purge 后可从未加密备份完整恢复', async () => {
    const before = await counts();
    const created = (await runtime.create({ kind: 'pre_delete', label: 'full-db-test' })) as { id: string };
    const purged = (await runtime.purgeAll({ confirm: '清空' })) as { purged: number; backupId: string };
    expect(purged.purged).toBeGreaterThan(10);
    expect((await counts()).chapters).toBe(0);

    const restored = (await runtime.restore({ backupId: created.id })) as { restored: boolean };
    expect(restored.restored).toBe(true);
    expect(await counts()).toEqual(before);
  }, 60_000);

  it('③ 加密包：正确口令可恢复；错口令明确失败且原库不变、临时目录无残留', async () => {
    const enc = (await runtime.create({
      kind: 'manual',
      encrypt: true,
      passphrase: 'correct-passphrase',
    })) as { id: string; path: string; encrypted: boolean };
    expect(enc.encrypted).toBe(true);
    expect(enc.path.endsWith('.dump.enc')).toBe(true);

    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('novel-restore-'));

    await pool.query("UPDATE works SET title = '加密前的改动'");
    await expect(
      runtime.restore({ backupId: enc.id, passphrase: 'wrong-passphrase' }),
    ).rejects.toMatchObject({ code: 'E_BACKUP_DECRYPT' });

    // 原库未被改动（解密在 pg_restore 之前失败）
    const row = await pool.query<{ title: string }>('SELECT title FROM works LIMIT 1');
    expect(row.rows[0]?.title).toBe('加密前的改动');

    // 临时目录无残留
    const after = readdirSync(tmpdir()).filter((name) => name.startsWith('novel-restore-'));
    expect(after).toEqual(before);

    // 正确口令恢复成功
    const restored = (await runtime.restore({ backupId: enc.id, passphrase: 'correct-passphrase' })) as {
      restored: boolean;
    };
    expect(restored.restored).toBe(true);
    const final = await pool.query<{ title: string }>('SELECT title FROM works LIMIT 1');
    expect(final.rows[0]?.title).toBe('备份恢复作品');
  }, 60_000);
});
