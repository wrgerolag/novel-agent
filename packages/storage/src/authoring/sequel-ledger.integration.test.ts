/**
 * 续写三本账（批次 B）在真库上的行为：线索草稿、逐章梗概、时间线事实。
 *
 * 为什么必须真库：这三条的核心都是**版本语义**——
 * 「一次批量写只产一个圣经版本」「按 label 去重后不产生空版本」「重复写梗概是覆盖不是加行」，
 * 这些都不是纯函数能证的。
 *
 * 另有一条顺带要证的：`chapter_summaries` 全仓此前**没有写入方**，
 * 而生成期的 `summary` 段一直在读它（`chapter-store.getRecentSummaries`）。
 * 续写分析把梗概落进这张表，那个空段位第一次有数据——所以 ⑤ 跨到 chapter-store 去读。
 */
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { createAuthoringStore, createChapterStore, type AuthoringStore, type ChapterStore } from '@novel/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let db: TestDb;
let store: AuthoringStore;
let chapters: ChapterStore;
let workId = '';

beforeAll(async () => {
  db = await withTestDb();
  store = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const created = await store.createWork({ title: '线索账本' });
  workId = created.work.id;
});

afterAll(async () => {
  await db?.close();
});

describe('① 线索草稿（origin/confirmed）', () => {
  it('批量三条只产一个圣经版本，且都是未确认的 open 条目', async () => {
    const result = await store.createBibleForeshadowDrafts(workId, [
      { label: '灯笼上刻的字没解释', setChapterNo: 3, notes: '第3章出现，之后再没提' },
      { label: '阿晚为何认识死者', setChapterNo: 7 },
      { label: '第七封信始终没拆开', plannedPayoffChapterNo: null, notes: null },
    ]);
    expect(result.created).toBe(3);
    expect(result.skipped).toBe(0);
    expect(result.bible.version).toBe(1);
    expect(result.bible.foreshadows).toHaveLength(3);
    expect(result.bible.foreshadows.every((item) => item.origin === 'sequel' && item.confirmed === false)).toBe(true);
    expect(result.bible.foreshadows.every((item) => item.status === 'open')).toBe(true);
    expect(result.bible.foreshadows[0]?.setChapterNo).toBe(3);
  });

  it('重跑同 label：一条不建、也不留一个内容相同的空版本', async () => {
    const again = await store.createBibleForeshadowDrafts(workId, [
      { label: ' 灯笼上刻的字没解释 ', setChapterNo: 99 },
      { label: '', setChapterNo: 1 },
      { label: '新坑：渡口灯自亮', setChapterNo: 12 },
    ]);
    expect(again.created).toBe(1);
    // 给了 3 条、新增 1 条 → skipped=2（一条 label 已存在、一条是空白）。
    // 口径必须是「给了几条 vs 真新增几条」，否则作者看到「跳过 1 条」会以为另 1 条落库了。
    expect(again.skipped).toBe(2);
    expect(again.bible.version).toBe(2);
    expect(again.bible.foreshadows).toHaveLength(4);
    // 空白 label 不进账，越界章号也不覆盖原有的第 3 章出处
    expect(again.bible.foreshadows.find((item) => item.label === '灯笼上刻的字没解释')?.setChapterNo).toBe(3);
  });

  it('作者在线索板上勾确认：走 PATCH 的同一条列白名单，产新版本且其余条目原样带过去', async () => {
    const bible = await store.getLatestBible(workId);
    const target = bible?.foreshadows.find((item) => item.label === '第七封信始终没拆开');
    expect(target).toBeDefined();
    const updated = await store.updateBibleEntity(workId, 'foreshadows', target?.id ?? '', {
      confirmed: true,
      plannedPayoffChapterNo: 52,
    });
    const next = updated.bible;
    expect(next.version).toBe(3);
    expect(next.foreshadows).toHaveLength(4);
    const confirmedRow = next.foreshadows.find((item) => item.label === '第七封信始终没拆开');
    expect(confirmedRow?.confirmed).toBe(true);
    expect(confirmedRow?.plannedPayoffChapterNo).toBe(52);
    // 人工确认过的仍带 origin，界面才能一直区分「机器猜的」与「作者写的」
    expect(confirmedRow?.origin).toBe('sequel');
  });
});

describe('② 逐章梗概（补上 chapter_summaries 缺失的写入方）', () => {
  it('只写真实存在的章；不存在的章号进 missing 而不是炸外键', async () => {
    const created = await chapters.createChapter({ workId, chapterNo: 1, title: '第一章' });
    await chapters.saveVersion({ chapterId: created.id, body: '正文一。'.repeat(30), origin: 'import' });
    const second = await chapters.createChapter({ workId, chapterNo: 2, title: '第二章' });
    await chapters.saveVersion({ chapterId: second.id, body: '正文二。'.repeat(30), origin: 'import' });

    const result = await store.saveChapterSummaries(workId, [
      { chapterNo: 1, summary: '沈砚在渡口接到一封没有署名的信。', wordCount: 1800 },
      { chapterNo: 2, summary: '阿晚承认她认得死者。', wordCount: 1600 },
      { chapterNo: 77, summary: '这条属于一部不存在的章。' },
      { chapterNo: 2, summary: '   ' },
    ]);
    expect(result.written).toBe(2);
    // 章号不存在与「空梗概」是两回事：前者要报给作者（他以为扫过了），后者只是模型没给内容
    expect(result.missingChapterNos).toEqual([77]);
    expect(result.blankSkipped).toBe(1);

    const listed = await store.listChapterSummaries(workId, { fromChapterNo: 1, limit: 10 });
    expect(listed.map((item) => item.chapterNo)).toEqual([1, 2]);
    expect(listed[1]?.summary).toBe('阿晚承认她认得死者。');
  });

  it('重复写同一章是覆盖（续跑安全），且生成期的 summary 段真能读到', async () => {
    await store.saveChapterSummaries(workId, [{ chapterNo: 1, summary: '改写后的第一章梗概。', wordCount: 1900 }]);
    // 同一次调用里给同一章两条有效梗概：必须在入库前合成一条，
    // 否则 `ON CONFLICT DO UPDATE` 会报「cannot affect row a second time」，整批写不进去
    const dup = await store.saveChapterSummaries(workId, [
      { chapterNo: 1, summary: '第一次写法。' },
      { chapterNo: 1, summary: '第二次写法。' },
    ]);
    expect(dup.written).toBe(1);
    const listedAfterDup = await store.listChapterSummaries(workId, { limit: 5 });
    expect(listedAfterDup[0]?.summary).toBe('第二次写法。');
    await store.saveChapterSummaries(workId, [{ chapterNo: 1, summary: '改写后的第一章梗概。', wordCount: 1900 }]);
    const rows = await db.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM chapter_summaries s JOIN chapters c ON c.id = s.chapter_id WHERE c.work_id = $1`,
      [workId],
    );
    expect(Number(rows.rows[0]?.n)).toBe(2);
    const listed = await store.listChapterSummaries(workId, { limit: 5 });
    expect(listed[0]?.summary).toBe('改写后的第一章梗概。');

    // 生成期的「前情摘要」段就是这么读的：第 3 章之前有 1、2 两章的梗概
    const recent = await chapters.getRecentSummaries(workId, 3, 5);
    expect(recent.map((item) => item.chapterNo)).toEqual([2, 1]);
  });

  it('区间取用：fromChapterNo 让续跑只看没扫过的部分', async () => {
    const from2 = await store.listChapterSummaries(workId, { fromChapterNo: 2, limit: 5 });
    expect(from2.map((item) => item.chapterNo)).toEqual([2]);
  });
});

describe('②½ 批量确认线索草稿', () => {
  it('一次请求只产一个圣经版本；没有待确认项时不再克隆版本', async () => {
    const before = await store.getLatestBible(workId);
    const pending = (before?.foreshadows ?? []).filter((item) => !item.confirmed);
    expect(pending.length).toBeGreaterThan(0);

    const result = await store.confirmBibleForeshadows(workId, { ids: pending.map((item) => item.id) });
    expect(result.confirmed).toBe(pending.length);
    expect(result.bible.version).toBe((before?.version ?? 0) + 1);
    expect(result.bible.foreshadows.every((item) => item.confirmed)).toBe(true);
    // 逐条确认会每条克隆一本圣经，且克隆行换 id → 第二条起必然 409；批量入口就是为这条坑开的

    const again = await store.confirmBibleForeshadows(workId);
    expect(again.confirmed).toBe(0);
    expect(again.bible.version).toBe(result.bible.version);
  });
});

describe('③ 前情账本落进时间线', () => {  it('同一条事实重写不增行；带章号的落进 chapter_no', async () => {
    const first = await store.createBibleTimelineFacts(workId, [
      { chapterNo: 3, event: '灯笼上刻的是死者之名' },
      { chapterNo: 3, event: '灯笼上刻的是死者之名 ' },
      { chapterNo: null, event: '渡口连续三夜无船' },
    ]);
    expect(first.created).toBe(2);
    expect(first.skipped).toBe(1);
    expect(first.bible.timeline.find((item) => item.event === '灯笼上刻的是死者之名')?.chapterNo).toBe(3);

    const before = first.bible.version;
    const again = await store.createBibleTimelineFacts(workId, [{ chapterNo: 3, event: '灯笼上刻的是死者之名' }]);
    expect(again.created).toBe(0);
    expect(again.bible.version).toBe(before);
  });
});
