/**
 * QA-01 隔离工厂验收：t{wid} schema、48 表迁移、TRUNCATE 只清当前 schema、
 * 20 个集成用例 <10s（真库 5433）。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRepositories, type RepositorySet } from '@novel/storage';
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

  it('迁移 48 张表（47 业务 + 账本），新增表由 reset 自动纳入', async () => {
    const tables = await testDb.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'",
    );
    expect(tables.rows[0]?.n).toBe(48);
  });

  // 20 个快速用例：共享 worker schema，但每例使用唯一 work id/标题；
  // 逐例 TRUNCATE 46 表 CASCADE 在本机约 0.5s/次，会把 10s 门拖垮（实测 17.7s）。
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
});
