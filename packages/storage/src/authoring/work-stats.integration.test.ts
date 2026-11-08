/**
 * 作品字数/章数（迁移 0050 之后一律现算）。
 *
 * 为什么必须真库：这条修复的整个前提就是「works 上那两个缓存列全仓没有写入方，
 * 而 UI 拿它们当事实显示」——本机实测一部 30 章 95459 字的书，缓存列仍是 0/0。
 * 「读 chapters 派生」这件事只能在真库上看得到结果，jsdom 与纯函数都证不了。
 *
 * 四件事分别钉住：
 * ① 列表与详情同口径，数字来自 chapters 而不是某个列；
 * ② 软删章不计入（否则「回收站里的章」会虚增字数）；
 * ③ 改完正文立刻可见——这条是「缓存列会不会又漂移」的反证：中间没有任何东西要回填；
 * ④ 两个列确实已不在表上，防止有人把「写缓存列才算对」的老习惯改回来。
 */
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { createAuthoringStore, type AuthoringStore } from '@novel/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let db: TestDb;
let store: AuthoringStore;

/** 直接造章节行：这里要验的是「读」的口径，写入路径由 chapter-store 自己的用例负责。 */
async function seedChapter(workId: string, chapterNo: number, wordCount: number): Promise<string> {
  const result = await db.pool.query<{ id: string }>(
    `INSERT INTO chapters (work_id, chapter_no, title, word_count)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [workId, chapterNo, `第${String(chapterNo)}章`, wordCount],
  );
  return result.rows[0]?.id as string;
}

beforeAll(async () => {
  db = await withTestDb();
  store = createAuthoringStore(db.pool as never);
});

afterAll(async () => {
  await db?.close();
});

describe('① 列表与详情同口径', () => {
  it('字数是各章 word_count 之和，章数是未删章节行数', async () => {
    const created = await store.createWork({ title: '派生统计', targetLength: 5000 });
    const workId = created.work.id;
    await seedChapter(workId, 1, 1200);
    await seedChapter(workId, 2, 800);

    const detail = await store.getWork(workId);
    expect(detail?.wordCount).toBe(2000);
    expect(detail?.chapterCount).toBe(2);

    const listed = (await store.listWorks({ limit: 100 })).items.find((item) => item.id === workId);
    expect(listed?.wordCount).toBe(2000);
    expect(listed?.chapterCount).toBe(2);
    // 新建作品还没有章节时必须是 0/0，而不是 undefined——UI 的完成度除法直接吃这个值。
    const fresh = await store.createWork({ title: '空作品' });
    expect(fresh.work.wordCount).toBe(0);
    expect(fresh.work.chapterCount).toBe(0);
  });
});

describe('② 软删章不计入', () => {
  it('deleted_at 非空的章节既不算章数也不加字数', async () => {
    const created = await store.createWork({ title: '含回收站章节' });
    const workId = created.work.id;
    await seedChapter(workId, 1, 1000);
    const doomed = await seedChapter(workId, 2, 900);
    await db.pool.query(`UPDATE chapters SET deleted_at = now() WHERE id = $1`, [doomed]);

    const detail = await store.getWork(workId);
    expect(detail?.chapterCount).toBe(1);
    expect(detail?.wordCount).toBe(1000);
  });
});

describe('③ 落稿即可见（无回填环节）', () => {
  it('改 chapters.word_count 后，下一次读就是新值', async () => {
    const created = await store.createWork({ title: '边写边看' });
    const workId = created.work.id;
    const chapterId = await seedChapter(workId, 1, 300);

    expect((await store.getWork(workId))?.wordCount).toBe(300);

    await db.pool.query(`UPDATE chapters SET word_count = 3030 WHERE id = $1`, [chapterId]);
    const after = await store.getWork(workId);
    expect(after?.wordCount).toBe(3030);
    expect(after?.chapterCount).toBe(1);

    // 写路径（updateWork）返回的也必须是同一口径，不能退回「统计缺失」的老形状。
    const updated = await store.updateWork(workId, (after as { rowVersion: number }).rowVersion, {
      title: '边写边看·改',
    });
    expect(updated.wordCount).toBe(3030);
    expect(updated.chapterCount).toBe(1);
  });
});

describe('④ 缓存列已彻底不存在', () => {
  it('works 表上没有 word_count_cached / chapter_count_cached', async () => {
    const result = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'works'
          AND column_name IN ('word_count_cached', 'chapter_count_cached')`,
    );
    expect(result.rows).toHaveLength(0);
  });
});
