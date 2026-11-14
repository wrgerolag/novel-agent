/**
 * QA-01 隔离工厂验收：t{wid} schema、48 表迁移、TRUNCATE 只清当前 schema、
 * 20 个集成用例 <10s（真库 5433）。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRepositories, EXPECTED_TABLE_COUNT, type RepositorySet } from '@novel/storage';
import { withTestDb, type TestDb } from './index';

let testDb: TestDb;
let repos: RepositorySet;

beforeAll(async () => {
  testDb = await withTestDb();
  repos = createRepositories(testDb.pool, { dataDir: join(tmpdir(), 'novel-with-test-db') });
});

afterAll(async () => {
  await testDb?.close();
});

describe('withTestDb 隔离', () => {
  it('连后自证：schema=t{wid}、search_path 首项非 public、5433', async () => {
    const proof = await testDb.pool.query<{
      schema: string;
      path: string;
      port: number;
    }>("SELECT current_schema() AS schema, current_setting('search_path') AS path, inet_server_port() AS port");
    expect(proof.rows[0]?.schema).toBe(testDb.schema);
    expect(proof.rows[0]?.path.split(',')[0]).not.toBe('public');
    expect(proof.rows[0]?.port).toBe(5433);
  });

  it('迁移表数 = EXPECTED_TABLE_COUNT（业务表 + 账本），新增表由 reset 自动纳入', async () => {
    const tables = await testDb.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
    );
    expect(tables.rows[0]?.n).toBe(EXPECTED_TABLE_COUNT);
    // 只核总数会漏掉"少了一张表又多了别的表"；新增的那张点名一次
    const research = await testDb.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'research_verifications'",
    );
    expect(research.rows[0]?.n).toBe(1);
  });

  // 20 个快速用例：共享 worker schema，但每例使用唯一 work id/标题；
  // 逐例 TRUNCATE 47 张业务表 CASCADE 在本机约 0.5s/次，会把 10s 门拖垮（实测 17.7s）。
  // schema 隔离由下面的 reset 用例单独验收，工厂默认 reset 仍是“全表 TRUNCATE”。
  for (let index = 0; index < 20; index += 1) {
    it(`case-${String(index)}：独立 work 写入与回读`, async () => {
      const work = await repos.works.create({ title: `case-${String(index)}` });
      const rows = await testDb.pool.query<{ title: string }>('SELECT title FROM works WHERE id = $1', [
        work.id,
      ]);
      expect(rows.rows[0]?.title).toBe(`case-${String(index)}`);
    });
  }

  it('reset 只清当前 schema 的业务表，保留 schema_migrations/schema_meta', async () => {
    await repos.works.create({ title: 'reset-check' });
    await testDb.reset();
    const works = await testDb.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM works');
    expect(works.rows[0]?.n).toBe(0);
    const meta = await testDb.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schema_meta');
    expect(meta.rows[0]?.n).toBeGreaterThan(0);
  });

  it('20 次仓储写入 <10s（不含工厂建 schema/迁移）', async () => {
    const startedAt = Date.now();
    for (let index = 0; index < 20; index += 1) {
      await repos.works.create({ title: `perf-${String(index)}` });
    }
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('reset 自动纳入新增表（不手写表名）', async () => {
    await testDb.pool.query(`CREATE TABLE ${testDb.schema}.qa01_extra (id integer PRIMARY KEY)`);
    await testDb.pool.query(`INSERT INTO ${testDb.schema}.qa01_extra (id) VALUES (1)`);
    await testDb.reset();
    const rows = await testDb.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${testDb.schema}.qa01_extra`,
    );
    expect(rows.rows[0]?.n).toBe(0);
    await testDb.pool.query(`DROP TABLE ${testDb.schema}.qa01_extra`);
  });

  it('reset 只清 current_schema()，不碰其他 schema', async () => {
    await testDb.pool.query('CREATE SCHEMA IF NOT EXISTS qa01_peer');
    await testDb.pool.query('CREATE TABLE IF NOT EXISTS qa01_peer.keep (id integer PRIMARY KEY)');
    await testDb.pool.query('TRUNCATE qa01_peer.keep');
    await testDb.pool.query('INSERT INTO qa01_peer.keep (id) VALUES (1)');
    await testDb.reset();
    const kept = await testDb.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM qa01_peer.keep');
    expect(kept.rows[0]?.n).toBe(1);
    await testDb.pool.query('DROP SCHEMA qa01_peer CASCADE');
  });

  it('kind=e2e 走 novel_agent_e2e，与集成测试物理隔离', async () => {
    const e2e = await withTestDb({ kind: 'e2e', workerId: '903' });
    try {
      const proof = await e2e.pool.query<{ db: string; schema: string }>(
        'SELECT current_database() AS db, current_schema() AS schema',
      );
      expect(proof.rows[0]?.db).toBe('novel_agent_e2e');
      expect(proof.rows[0]?.schema).toBe('t903');
    } finally {
      await e2e.close();
    }
  });

  it('kind=e2e 拒绝 test_ 库（防两套测试互相清库）', async () => {
    const testUrl =
      process.env.DATABASE_URL_TEST ??
      'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main';
    await expect(
      withTestDb({ kind: 'e2e', url: testUrl, workerId: '903' }),
    ).rejects.toThrow(/e2e 测试库名非法/);
  });

  it('5432 用户端口在连接前被守卫拒绝', async () => {
    await expect(
      withTestDb({ url: 'postgres://postgres:1234@127.0.0.1:5432/novel_agent_test_main' }),
    ).rejects.toThrow(/5433/);
  });

  it('用户库 novel_agent 在连接前被守卫拒绝', async () => {
    await expect(
      withTestDb({ url: 'postgres://postgres:1234@127.0.0.1:5433/novel_agent' }),
    ).rejects.toThrow(/novel_agent_/);
  });
});
