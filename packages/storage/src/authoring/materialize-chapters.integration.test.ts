/**
 * 章纲落成章节的真库测试（PRD 9.2：「章纲确认」是作品进入创作中的触发条件）。
 *
 * 这一条契约的价值全在「不该动的绝对不动」：作者手建过的章节、写过的正文、软删掉的章号，
 * 都不能被一次补齐冲掉。所以断言的重心是三种不覆盖，而不是能不能插进去。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringStore } from './pg-store';
import type { AuthoringStore } from './types';
import { createRepositories } from '../repositories';
import { withTestDb } from '../testing/index';
import type { PgPool } from '../drivers/pg/pool';
import type { RepositorySet } from '../repository/ports';

const DATA_DIR = join(tmpdir(), 'novel-materialize-chapters-test');

let pool: PgPool;
let store: AuthoringStore;
let repos: RepositorySet;
let testDb: Awaited<ReturnType<typeof withTestDb>>;

beforeAll(async () => {
  testDb = await withTestDb();
  pool = testDb.pool;
  store = createAuthoringStore(pool);
  repos = createRepositories(pool, { dataDir: DATA_DIR });
});

afterAll(async () => {
  await testDb?.close();
});

interface ChapterRow {
  id: string;
  chapter_no: number;
  title: string | null;
  status: string;
  volume_no: number;
  order_index: number;
  word_count: number;
  outline_chapter_id: string | null;
  deleted_at: Date | null;
}

async function rowsOf(workId: string): Promise<readonly ChapterRow[]> {
  const result = await pool.query<ChapterRow>(
    `SELECT id, chapter_no, title, status, volume_no, order_index, word_count, outline_chapter_id, deleted_at
       FROM chapters WHERE work_id = $1 ORDER BY chapter_no`,
    [workId],
  );
  return result.rows;
}

async function seedWork(): Promise<string> {
  const work = await repos.works.create({
    title: `建章测试-${String(Date.now())}-${Math.random().toString(36).slice(2, 6)}`,
  });
  return work.id;
}

/** 逐级确认到 L2；volumes 给 L1 的卷区间，省略即模拟卷纲里没有可用区间。 */
async function seedConfirmedL2(
  workId: string,
  input: {
    readonly chapterCount: number;
    readonly volumes?: readonly Record<string, unknown>[];
  },
): Promise<string> {
  const l0 = await store.createOutline({ workId, level: 'L0', payload: { theme: '测试' } });
  await store.confirmOutline(l0.id);
  const l1 = await store.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: input.volumes === undefined ? {} : { volumes: input.volumes },
  });
  await store.confirmOutline(l1.id);
  const l2 = await store.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: Array.from({ length: input.chapterCount }, (_, index) => ({
      chapterNo: index + 1,
      title: `第 ${String(index + 1)} 章`,
      events: [`事件 ${String(index + 1)}`],
      hook: `钩子 ${String(index + 1)}`,
      wordTarget: 3000,
    })),
  });
  await store.confirmOutline(l2.id);
  return l2.id;
}

describe('materializeChaptersFromOutline', () => {
  it('按已确认章纲建出待写章节，标题与绑定都来自章纲', async () => {
    const workId = await seedWork();
    const l2 = await seedConfirmedL2(workId, {
      chapterCount: 3,
      volumes: [{ no: 1, chapterFrom: 1, chapterTo: 3 }],
    });

    const result = await store.materializeChaptersFromOutline(l2);

    expect(result.outlineChapterCount).toBe(3);
    expect(result.created.map((row) => row.chapterNo)).toEqual([1, 2, 3]);
    const rows = await rowsOf(workId);
    expect(rows.map((row) => row.title)).toEqual(['第 1 章', '第 2 章', '第 3 章']);
    expect(rows.every((row) => row.status === 'planned')).toBe(true);
    expect(rows.every((row) => row.word_count === 0)).toBe(true);
    // 绑定必须逐章对上：章纲对照面板靠 outline_chapter_id，绑错一章就展示错一章的剧情。
    const outlineDetail = await store.getOutline(l2, { chapterLimit: 10 });
    if (outlineDetail === null) throw new Error(`大纲 ${l2} 读取失败，无法比对绑定`);
    expect(rows.map((row) => row.outline_chapter_id)).toEqual(
      outlineDetail.chapters.map((chapter) => chapter.id),
    );
    expect(rows.every((row) => row.outline_chapter_id !== null)).toBe(true);
  });

  it('卷号按 L1 区间归属，落在区间之外的归第 1 卷', async () => {
    const workId = await seedWork();
    const l2 = await seedConfirmedL2(workId, {
      chapterCount: 5,
      volumes: [
        { no: 2, chapterFrom: 4, chapterTo: 5 },
        { no: 1, chapterFrom: 1, chapterTo: 3 },
      ],
    });

    await store.materializeChaptersFromOutline(l2);

    const rows = await rowsOf(workId);
    expect(rows.map((row) => row.volume_no)).toEqual([1, 1, 1, 2, 2]);
    expect(rows.map((row) => row.order_index)).toEqual([1, 2, 3, 4, 5]);
  });

  it('卷纲里没有可用区间时一律第 1 卷', async () => {
    const workId = await seedWork();
    const l2 = await seedConfirmedL2(workId, { chapterCount: 2 });

    await store.materializeChaptersFromOutline(l2);

    expect((await rowsOf(workId)).map((row) => row.volume_no)).toEqual([1, 1]);
  });

  it('重复补齐只补缺失章号，已建出来的一行都不再加', async () => {
    const workId = await seedWork();
    const l2 = await seedConfirmedL2(workId, { chapterCount: 4 });

    const first = await store.materializeChaptersFromOutline(l2);
    const second = await store.materializeChaptersFromOutline(l2);

    expect(first.created).toHaveLength(4);
    expect(second.created).toEqual([]);
    expect(second.outlineChapterCount).toBe(4);
    expect(await rowsOf(workId)).toHaveLength(4);
  });

  it('作者手建过的章节保持原样：标题、状态与章纲绑定都不覆盖', async () => {
    const workId = await seedWork();
    const l2 = await seedConfirmedL2(workId, { chapterCount: 3 });
    await repos.chapters.create({ workId, chapterNo: 2, title: '我自己起的名字', volumeNo: 1 });

    const result = await store.materializeChaptersFromOutline(l2);

    expect(result.created.map((row) => row.chapterNo)).toEqual([1, 3]);
    const rows = await rowsOf(workId);
    const manual = rows.find((row) => row.chapter_no === 2);
    expect(manual?.title).toBe('我自己起的名字');
    expect(manual?.status).toBe('planned');
    expect(manual?.outline_chapter_id).toBeNull();
  });

  it('软删掉的章号不会被章纲重建', async () => {
    const workId = await seedWork();
    const l2 = await seedConfirmedL2(workId, { chapterCount: 3 });
    await store.materializeChaptersFromOutline(l2);
    const rows = await rowsOf(workId);
    const removed = rows.find((row) => row.chapter_no === 2);
    expect(removed).toBeDefined();
    await pool.query('UPDATE chapters SET deleted_at = now() WHERE id = $1', [removed?.id]);

    const again = await store.materializeChaptersFromOutline(l2);

    expect(again.created).toEqual([]);
    expect(await rowsOf(workId)).toHaveLength(3);
  });

  it('只有已确认的 L2 能落成章节', async () => {
    const workId = await seedWork();
    const l0 = await store.createOutline({ workId, level: 'L0', payload: { theme: '测试' } });
    await store.confirmOutline(l0.id);
    const l1 = await store.createOutline({ workId, level: 'L1', parentId: l0.id, payload: {} });
    await store.confirmOutline(l1.id);

    await expect(store.materializeChaptersFromOutline(l1.id)).rejects.toThrow(/只有 L2/);

    const draftL2 = await store.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      chapters: [{ chapterNo: 1, title: '未确认', events: ['事件'] }],
    });
    await expect(store.materializeChaptersFromOutline(draftL2.id)).rejects.toThrow(/尚未确认/);
    expect(await rowsOf(workId)).toHaveLength(0);
  });

  it('大纲不存在时报错，不会静默建到别的作品上', async () => {
    await expect(store.materializeChaptersFromOutline('00000000-0000-0000-0000-000000000000'))
      .rejects.toThrow(/不存在/);
  });
});
