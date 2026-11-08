/**
 * 改纲级联（`syncChaptersWithConfirmedOutline`）与提案作废（`expirePendingEntityProposals`）的真库行为。
 *
 * 为什么必须真库：这条链的全部语义都在关系上——「作者当初是按哪一版章纲写的这一章」
 * 记在 `chapters.outline_chapter_id`，「最新生效的章纲是哪一版」记在 `outlines.status`，
 * 「内容到底变没变」要比对 `outline_chapters` 的六个字段指纹。jsdom 拿不到这些关系。
 *
 * 补的是审查里那条最实的缺口：采纳改纲后只产一份新 L2 草稿，`chapters` 一字不动，
 * `stale_reason='outline_changed'` 这个值只存在于迁移注释里，全仓零写入方——
 * 于是作者改了纲，后面几十章正文照样显示「正常」，直到读者指出前后不搭才发现。
 */
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { createAuthoringStore, type AuthoringStore } from '@novel/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let db: TestDb;
let store: AuthoringStore;

async function newWork(title: string): Promise<string> {
  const created = await store.createWork({ title });
  return created.work.id;
}

/** 造一章：有版本就等同「已写过正文」，级联只标这种章。 */
async function seedChapter(
  workId: string,
  chapterNo: number,
  input: { withContent: boolean; outlineChapterId?: string | null },
): Promise<string> {
  const inserted = await db.pool.query<{ id: string }>(
    `INSERT INTO chapters (work_id, chapter_no, title, status, word_count, outline_chapter_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [workId, chapterNo, `第${String(chapterNo)}章`, input.withContent ? 'draft' : 'planned', input.withContent ? 2000 : 0, input.outlineChapterId ?? null],
  );
  const id = inserted.rows[0]?.id as string;
  if (input.withContent) {
    const version = await db.pool.query<{ id: string }>(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, '正文一段。', 2000, 'ai') RETURNING id`,
      [id],
    );
    await db.pool.query(`UPDATE chapters SET current_version_id = $2 WHERE id = $1`, [id, version.rows[0]?.id]);
  }
  return id;
}

async function chapterRow(chapterId: string): Promise<{
  stale_at: string | null;
  stale_reason: string | null;
  outline_chapter_id: string | null;
}> {
  const result = await db.pool.query<{ stale_at: string | null; stale_reason: string | null; outline_chapter_id: string | null }>(
    'SELECT stale_at, stale_reason, outline_chapter_id FROM chapters WHERE id = $1',
    [chapterId],
  );
  return result.rows[0] as { stale_at: string | null; stale_reason: string | null; outline_chapter_id: string | null };
}

/** 建一份 L2 并确认，返回它的章纲条目 id（按章号取）。 */
async function confirmedL2(
  workId: string,
  chapters: readonly { chapterNo: number; title: string; hook?: string }[],
): Promise<{ outlineId: string; byChapterNo: Map<number, string> }> {
  const l0 = await store.createOutline({ workId, level: 'L0', payload: { theme: '甲' } });
  await store.confirmOutline(l0.id);
  const l1 = await store.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ name: '卷一', chapterFrom: 1, chapterTo: Math.max(...chapters.map((c) => c.chapterNo)) }] },
  });
  await store.confirmOutline(l1.id);
  const l2 = await store.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    payload: {},
    chapters: chapters.map((item) => ({ chapterNo: item.chapterNo, title: item.title, hook: item.hook ?? null })),
  });
  await store.confirmOutline(l2.id);
  const entries = await db.pool.query<{ id: string; chapter_no: number }>(
    'SELECT id, chapter_no FROM outline_chapters WHERE outline_id = $1',
    [l2.id],
  );
  return { outlineId: l2.id, byChapterNo: new Map(entries.rows.map((row) => [row.chapter_no, row.id])) };
}

beforeAll(async () => {
  db = await withTestDb();
  store = createAuthoringStore(db.pool as never);
});

afterAll(async () => {
  await db?.close();
});

describe('① 章纲改动只标真受影响的章', () => {
  it('内容变的标脏并换绑；内容没变的只换版本指针；区间外那章解绑并标脏', async () => {
    const workId = await newWork('级联·逐章判定');
    const first = await confirmedL2(workId, [
      { chapterNo: 1, title: '渡口', hook: '第一版钩子' },
      { chapterNo: 2, title: '讣告', hook: '要改的那章' },
      { chapterNo: 3, title: '旧档' },
    ]);
    const c1 = await seedChapter(workId, 1, { withContent: true, outlineChapterId: first.byChapterNo.get(1) ?? null });
    const c2 = await seedChapter(workId, 2, { withContent: true, outlineChapterId: first.byChapterNo.get(2) ?? null });
    const c3 = await seedChapter(workId, 3, { withContent: false, outlineChapterId: first.byChapterNo.get(3) ?? null });
    // 第 4 章作者自己写过正文，但改纲后新区间只到第 3 章
    const c4 = await seedChapter(workId, 4, { withContent: true, outlineChapterId: null });

    // 改第 2 章的章纲，第 1、3 章一字不动
    const second = await confirmedL2(workId, [
      { chapterNo: 1, title: '渡口', hook: '第一版钩子' },
      { chapterNo: 2, title: '讣告', hook: '换思路：先亮身份再亮动机' },
      { chapterNo: 3, title: '旧档' },
    ]);

    const result = await store.syncChaptersWithConfirmedOutline(workId);
    // 两章中招：第 2 章章纲内容变了、第 4 章已不被最新章纲覆盖
    expect(result.markedStale).toBe(2);
    expect(result.rebound).toBeGreaterThanOrEqual(3);

    const after2 = await chapterRow(c2);
    expect(after2.stale_reason).toBe('outline_changed');
    expect(after2.stale_at).not.toBeNull();
    expect(after2.outline_chapter_id).toBe(second.byChapterNo.get(2) ?? null);

    // 内容没变的那章不能被拖着返工——这是「改纲就全量标脏」最招人烦的地方
    const after1 = await chapterRow(c1);
    expect(after1.stale_at).toBeNull();
    expect(after1.outline_chapter_id).toBe(second.byChapterNo.get(1) ?? null);

    // planned 章没有正文，谈不上「要重看」
    const after3 = await chapterRow(c3);
    expect(after3.stale_at).toBeNull();

    // 绑到已失效章纲、且新版里没有这一章 → 解绑 + 标脏
    const after4 = await chapterRow(c4);
    expect(after4.outline_chapter_id).toBeNull();
    expect(after4.stale_reason).toBe('outline_changed');
  });

  it('同一版重复执行是 0 行（幂等，重复点确认不会把作品越点越脏）', async () => {
    const workId = await newWork('级联·幂等');
    const outline = await confirmedL2(workId, [
      { chapterNo: 1, title: '第一章', hook: '钩子' },
      { chapterNo: 2, title: '第二章' },
    ]);
    await seedChapter(workId, 1, { withContent: true, outlineChapterId: outline.byChapterNo.get(1) ?? null });
    await seedChapter(workId, 2, { withContent: true, outlineChapterId: outline.byChapterNo.get(2) ?? null });

    const firstPass = await store.syncChaptersWithConfirmedOutline(workId);
    expect(firstPass.markedStale).toBe(0);
    const secondPass = await store.syncChaptersWithConfirmedOutline(workId);
    expect(secondPass).toEqual({ markedStale: 0, unbound: 0, rebound: 0 });
  });

  it('没有已确认 L2 时一章都不动（绝不能把全部章节集体标脏）', async () => {
    const workId = await newWork('级联·无生效章纲');
    await seedChapter(workId, 1, { withContent: true });
    const result = await store.syncChaptersWithConfirmedOutline(workId);
    expect(result).toEqual({ markedStale: 0, unbound: 0, rebound: 0 });
  });
});

describe('② 重新抽取作废上一轮未裁决提案', () => {
  it('pending 全部转 expired，已批准/已驳回的一字不动', async () => {
    const workId = await newWork('提案·作废旧轮次');
    await db.pool.query(
      `INSERT INTO entity_proposals (work_id, kind, name, payload_json, status)
       VALUES ($1,'character','林晚','{}'::jsonb,'pending'),
              ($1,'character','周沉','{}'::jsonb,'approved'),
              ($1,'world','记忆档案馆','{}'::jsonb,'rejected'),
              ($1,'world','旧街区','{}'::jsonb,'pending')`,
      [workId],
    );

    const result = await store.expirePendingEntityProposals(workId);
    expect(result.expired).toBe(2);

    const rows = await db.pool.query<{ name: string; status: string }>(
      'SELECT name, status FROM entity_proposals WHERE work_id = $1 ORDER BY name',
      [workId],
    );
    const byName = new Map(rows.rows.map((row) => [row.name, row.status]));
    expect(byName.get('林晚')).toBe('expired');
    expect(byName.get('旧街区')).toBe('expired');
    expect(byName.get('周沉')).toBe('approved');
    expect(byName.get('记忆档案馆')).toBe('rejected');

    // 再作废一次不该把已作废的当新账
    expect((await store.expirePendingEntityProposals(workId)).expired).toBe(0);
  });
});

describe('③ 原因码有数据库闸门', () => {
  it('中文整句写不进去（0051 的 CHECK），杜绝又一人随手写串文案', async () => {
    const workId = await newWork('级联·原因码闸门');
    const chapterId = await seedChapter(workId, 1, { withContent: true });
    await expect(
      db.pool.query(`UPDATE chapters SET stale_reason = '设定变更，需复核' WHERE id = $1`, [chapterId]),
    ).rejects.toThrow(/stale_reason|check|constraint/iu);
    // 四个码值都写得进去
    for (const code of ['chapter_rollback', 'task_rollback', 'outline_changed', 'setting_changed']) {
      await db.pool.query(`UPDATE chapters SET stale_reason = $2 WHERE id = $1`, [chapterId, code]);
    }
  });
});
