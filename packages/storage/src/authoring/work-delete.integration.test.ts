/**
 * 作品真删除（真库）。
 *
 * 软删改真删后，级联范围由数据库外键决定，纯单测证不了「到底删干净没有」：
 * ① works 行与 ON DELETE CASCADE 子表全部消失；
 * ② events / usage_ledger 的 SET NULL 外键保留审计行，只把 work_id 置空；
 * ③ 参考书共享池（refs，无 work_id）一行不少；
 * ④ 删除事务返回远端文件登记与记忆官型号，供行消失后清理外部资源；
 * ⑤ 旧 row_version 再删会被拦住，不会误删并发改动过的作品。
 */
import { createAuthoringStore, type AuthoringStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let db: TestDb;
let store: AuthoringStore;

interface Seeded {
  readonly workId: string;
  readonly rowVersion: number;
  readonly eventId: string;
}

async function seed(): Promise<Seeded> {
  const created = await store.createWork({ title: `真删演练-${String(Date.now())}`, targetLength: 5000 });
  const workId = created.work.id;
  const rowVersion = (
    await db.pool.query<{ row_version: number }>('SELECT row_version FROM works WHERE id = $1', [workId])
  ).rows[0]?.row_version;
  if (rowVersion === undefined) throw new Error('建作品后读不到 row_version');

  await db.pool.query(
    `INSERT INTO chapters (work_id, chapter_no, title, word_count) VALUES ($1, 1, '第1章', 1000)`,
    [workId],
  );
  await db.pool.query(
    `INSERT INTO qa_ratings (work_id, pair_id, left_ref, right_ref, winner)
     VALUES ($1, 'pair-1', 'v:a', 'v:b', 'left')`,
    [workId],
  );
  const event = await db.pool.query<{ id: string }>(
    `INSERT INTO events (name, work_id, props_json)
     VALUES ('work_created', $1, '{}'::jsonb) RETURNING id`,
    [workId],
  );
  await db.pool.query('UPDATE works SET memory_file_json = $2::jsonb WHERE id = $1', [
    workId,
    JSON.stringify({
      fileId: 'file-remote-1',
      contentHash: 'h1',
      uploadedAt: new Date().toISOString(),
      status: 'active',
    }),
  ]);
  await db.pool.query('UPDATE work_settings SET pipeline_json = $2::jsonb WHERE work_id = $1', [
    workId,
    JSON.stringify({ roles: { memory: 'model-memory-1' } }),
  ]);
  return { workId, rowVersion, eventId: event.rows[0]?.id ?? '' };
}

beforeAll(async () => {
  db = await withTestDb();
  store = createAuthoringStore(db.pool as never);
});

afterAll(async () => {
  await db?.close();
});

describe('作品真删除（真库级联）', () => {
  it('works 与 CASCADE 子表全部消失；SET NULL 审计行保留；参考书共享池不受影响', async () => {
    const refsBefore = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM refs');
    const seeded = await seed();

    const snapshot = await store.deleteWork(seeded.workId, seeded.rowVersion);
    expect(snapshot.memoryFile?.fileId).toBe('file-remote-1');
    expect(snapshot.memoryModelId).toBe('model-memory-1');

    const works = await db.pool.query('SELECT id FROM works WHERE id = $1', [seeded.workId]);
    expect(works.rows).toHaveLength(0);
    for (const table of ['chapters', 'qa_ratings', 'work_settings', 'work_refs', 'tasks', 'outlines']) {
      const left = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE work_id = $1`,
        [seeded.workId],
      );
      expect(left.rows[0]?.n, `${table} 应被级联清空`).toBe(0);
    }

    const event = await db.pool.query<{ work_id: string | null }>('SELECT work_id FROM events WHERE id = $1', [
      seeded.eventId,
    ]);
    expect(event.rows).toHaveLength(1);
    expect(event.rows[0]?.work_id).toBeNull();

    const refsAfter = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM refs');
    expect(refsAfter.rows[0]?.n).toBe(refsBefore.rows[0]?.n);
    expect(await store.getWork(seeded.workId)).toBeNull();
  });

  it('旧 row_version 再删 → 冲突，作品与数据都还在', async () => {
    const seeded = await seed();
    await expect(store.deleteWork(seeded.workId, seeded.rowVersion + 99)).rejects.toThrow();
    const works = await db.pool.query('SELECT id FROM works WHERE id = $1', [seeded.workId]);
    expect(works.rows).toHaveLength(1);
    // 用正确版本删除，避免把演练作品留给后续用例
    await store.deleteWork(seeded.workId, seeded.rowVersion);
  });
});
