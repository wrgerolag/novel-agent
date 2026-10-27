/**
 * 改纲提案与裁决的真库集成测试（契约 §6.3 #44 / FR-06.4）。
 *
 * 这一条契约的价值全在「采纳时不覆盖别人的编辑」，所以断言的重心不是能不能写进去，
 * 而是三种「不该写进去」的情形确实没写：基线漂移、重复裁决、没有章纲可改。
 *
 * 采纳产出的是**新的 L2 版本 + 旧版 superseded**（与 `updateOutline` 同路子），
 * 章纲是逐章执行的输入，覆盖式修改会让「改纲前正在写的那一版」消失。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringStore } from './pg-store';
import type { AuthoringStore, OutlineChangeChapter } from './types';
import { createRepositories } from '../repositories';
import { withTestDb } from '../testing/index';
import type { PgPool } from '../drivers/pg/pool';
import type { RepositorySet } from '../repository/ports';

const DATA_DIR = join(tmpdir(), 'novel-outline-change-test');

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

async function seedWork(): Promise<string> {
  const work = await repos.works.create({
    title: `改纲测试-${String(Date.now())}-${Math.random().toString(36).slice(2, 6)}`,
  });
  return work.id;
}

function chapter(chapterNo: number, hook: string): OutlineChangeChapter {
  return { chapterNo, title: `第${String(chapterNo)}章`, hook, events: ['事件'], wordTarget: 3000 };
}

/** 建一份 6 章的 L2 章纲作为基线。 */
async function seedOutline(workId: string): Promise<string> {
  const outline = await store.createOutline({
    workId,
    level: 'L2',
    chapters: [1, 2, 3, 4, 5, 6].map((no) => chapter(no, `原钩子${String(no)}`)),
  });
  return outline.id;
}

async function chaptersOf(outlineId: string): Promise<readonly { chapterNo: number; hook: string | null }[]> {
  const detail = await store.getOutline(outlineId, { chapterLimit: 100 });
  return (detail?.chapters ?? []).map((row) => ({ chapterNo: row.chapterNo, hook: row.hook }));
}

describe('改纲提案：创建与列表', () => {
  it('创建后能按 pending 列出，字段原样回读', async () => {
    const workId = await seedWork();
    await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      proposedAtChapter: 3,
      original: [chapter(4, '原钩子4'), chapter(5, '原钩子5')],
      proposed: [chapter(4, '新钩子4'), chapter(5, '新钩子5')],
      affectedFromChapter: 4,
      affectedToChapter: 5,
    });
    expect(created.status).toBe('pending');
    expect(created.proposedAtChapter).toBe(3);
    expect(created.affectedFromChapter).toBe(4);
    expect(created.affectedToChapter).toBe(5);
    expect(created.proposed.map((row) => row.hook)).toEqual(['新钩子4', '新钩子5']);
    expect(created.applied).toBeNull();
    expect(created.outlineId).toBeNull();

    const pending = await store.listOutlineChanges(workId, 'pending');
    expect(pending.map((row) => row.id)).toEqual([created.id]);
    expect(await store.getOutlineChange(created.id)).toMatchObject({ id: created.id, status: 'pending' });
  });

  it('同作品第二条待裁决提案被拒绝——区间可能重叠，采纳哪条都会盖掉另一条的假设', async () => {
    const workId = await seedWork();
    await seedOutline(workId);
    const base = {
      workId,
      original: [chapter(4, '原钩子4')],
      affectedFromChapter: 4,
      affectedToChapter: 4,
    };
    await store.createOutlineChange({ ...base, proposed: [chapter(4, 'A')] });
    await expect(store.createOutlineChange({ ...base, proposed: [chapter(4, 'B')] })).rejects.toThrow(
      /已有一条待确认/u,
    );
  });
});

describe('改纲提案：accept', () => {
  it('产出新的 L2 版本：区间内换成提案、区间外原样保留、旧版 superseded', async () => {
    const workId = await seedWork();
    const baseId = await seedOutline(workId);
    const base = await store.getOutline(baseId);
    expect(base?.version).toBe(1);

    const created = await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4'), chapter(5, '原钩子5')],
      proposed: [chapter(4, '新钩子4'), chapter(5, '新钩子5')],
      affectedFromChapter: 4,
      affectedToChapter: 5,
    });
    const decided = await store.decideOutlineChange(created.id, { decision: 'accept' });

    expect(decided.status).toBe('accepted');
    expect(decided.decidedAt).not.toBeNull();
    expect(decided.applied?.map((row) => row.hook)).toEqual(['新钩子4', '新钩子5']);
    expect(decided.outlineId).not.toBeNull();

    const nextId = decided.outlineId as string;
    const next = await store.getOutline(nextId, { chapterLimit: 100 });
    expect(next?.version).toBe(2);
    expect(next?.status).toBe('draft');
    expect(await chaptersOf(nextId)).toEqual([
      { chapterNo: 1, hook: '原钩子1' },
      { chapterNo: 2, hook: '原钩子2' },
      { chapterNo: 3, hook: '原钩子3' },
      { chapterNo: 4, hook: '新钩子4' },
      { chapterNo: 5, hook: '新钩子5' },
      { chapterNo: 6, hook: '原钩子6' },
    ]);
    // 旧版没被就地改，而是标成 superseded 保留下来（可追溯）。
    expect((await store.getOutline(baseId))?.status).toBe('superseded');
    expect((await chaptersOf(baseId))[3]).toEqual({ chapterNo: 4, hook: '原钩子4' });
  });

  it('提案可以扩写区间外的新章：applied 里的章号以提案为准，不撞唯一键', async () => {
    const workId = await seedWork();
    await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      original: [chapter(6, '原钩子6')],
      proposed: [chapter(6, '新钩子6'), chapter(7, '新章7')],
      affectedFromChapter: 6,
      affectedToChapter: 6,
    });
    const decided = await store.decideOutlineChange(created.id, { decision: 'accept' });
    const chapters = await chaptersOf(decided.outlineId as string);
    expect(chapters.map((row) => row.chapterNo)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(chapters[6]).toEqual({ chapterNo: 7, hook: '新章7' });
  });

  it('accept 时提案比区间短就是删章——这是改纲的正当操作，与 partial 的语义正好相反', async () => {
    const workId = await seedWork();
    await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4'), chapter(5, '原钩子5')],
      // 只留第 4 章：作者确认「第 5 章并入第 4 章」。
      proposed: [chapter(4, '合并后的4')],
      affectedFromChapter: 4,
      affectedToChapter: 5,
    });
    const decided = await store.decideOutlineChange(created.id, { decision: 'accept' });
    const chapters = await chaptersOf(decided.outlineId as string);
    expect(chapters.map((row) => row.chapterNo)).toEqual([1, 2, 3, 4, 6]);
    expect(chapters[3]).toEqual({ chapterNo: 4, hook: '合并后的4' });
  });

  it('FR-06.4 的字面验收：提出改纲之后、确认之前，章纲一个字都不动', async () => {
    const workId = await seedWork();
    const baseId = await seedOutline(workId);
    const before = await chaptersOf(baseId);

    await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4'), chapter(5, '原钩子5')],
      proposed: [chapter(4, '新钩子4'), chapter(5, '新钩子5')],
      affectedFromChapter: 4,
      affectedToChapter: 5,
    });

    // 提案只是「记一笔待确认」，不是「先改了再说」。
    expect(await store.listOutlines(workId, 'L2')).toHaveLength(1);
    expect(await chaptersOf(baseId)).toEqual(before);
    expect(before[3]).toEqual({ chapterNo: 4, hook: '原钩子4' });
  });

  it('基线在提案之后被改动过 → 拒绝采纳，且不产出新版本', async () => {
    const workId = await seedWork();
    const baseId = await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4')],
      proposed: [chapter(4, '新钩子4')],
      affectedFromChapter: 4,
      affectedToChapter: 4,
    });
    // 作者自己先把第 4 章改了（这会产出一个新版本并 supersede 旧的）。
    await store.updateOutline(baseId, { chapters: [1, 2, 3, 4, 5, 6].map((no) => chapter(no, `作者改过${String(no)}`)) });

    await expect(store.decideOutlineChange(created.id, { decision: 'accept' })).rejects.toThrow(
      /基线已不成立/u,
    );
    expect(await store.getOutlineChange(created.id)).toMatchObject({ status: 'pending', outlineId: null });
  });

  it('作品还没有 L2 章纲 → 拒绝而不是凭空建一份', async () => {
    const workId = await seedWork();
    const created = await store.createOutlineChange({
      workId,
      original: [],
      proposed: [chapter(1, '新钩子1')],
      affectedFromChapter: 1,
      affectedToChapter: 1,
    });
    await expect(store.decideOutlineChange(created.id, { decision: 'accept' })).rejects.toThrow(/还没有 L2 章纲/u);
  });
});

describe('改纲提案：partial 与 reject', () => {
  it('partial 生效的是作者给的子集，applied 记下实际内容', async () => {
    const workId = await seedWork();
    await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4'), chapter(5, '原钩子5')],
      proposed: [chapter(4, '新钩子4'), chapter(5, '新钩子5')],
      affectedFromChapter: 4,
      affectedToChapter: 5,
    });
    // 作者只接受第 4 章的新钩子，第 5 章保留原样。
    const decided = await store.decideOutlineChange(created.id, {
      decision: 'partial',
      applied: [chapter(4, '折中的4')],
    });
    expect(decided.status).toBe('partial');
    expect(decided.applied?.map((row) => row.hook)).toEqual(['折中的4']);
    const chapters = await chaptersOf(decided.outlineId as string);
    expect(chapters[3]).toEqual({ chapterNo: 4, hook: '折中的4' });
    // 第 5 章没被提案带进去，就绝不该变。
    expect(chapters[4]).toEqual({ chapterNo: 5, hook: '原钩子5' });
  });

  it('partial 不给内容时报错，不静默等价于 accept', async () => {
    const workId = await seedWork();
    await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4')],
      proposed: [chapter(4, '新钩子4')],
      affectedFromChapter: 4,
      affectedToChapter: 4,
    });
    await expect(store.decideOutlineChange(created.id, { decision: 'partial', applied: [] })).rejects.toThrow(
      /至少一条章纲/u,
    );
    expect(await store.getOutlineChange(created.id)).toMatchObject({ status: 'pending' });
  });

  it('reject 不动章纲、不产版本，只记状态', async () => {
    const workId = await seedWork();
    const baseId = await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4')],
      proposed: [chapter(4, '新钩子4')],
      affectedFromChapter: 4,
      affectedToChapter: 4,
    });
    const decided = await store.decideOutlineChange(created.id, { decision: 'reject' });
    expect(decided.status).toBe('rejected');
    expect(decided.applied).toBeNull();
    expect(decided.outlineId).toBeNull();
    expect(decided.decidedAt).not.toBeNull();
    expect((await store.getOutline(baseId))?.status).toBe('draft');
    expect((await chaptersOf(baseId))[3]).toEqual({ chapterNo: 4, hook: '原钩子4' });
  });

  it('重复裁决被拒——连点两次按钮不该产出两个版本', async () => {
    const workId = await seedWork();
    await seedOutline(workId);
    const created = await store.createOutlineChange({
      workId,
      original: [chapter(4, '原钩子4')],
      proposed: [chapter(4, '新钩子4')],
      affectedFromChapter: 4,
      affectedToChapter: 4,
    });
    await store.decideOutlineChange(created.id, { decision: 'accept' });
    await expect(store.decideOutlineChange(created.id, { decision: 'reject' })).rejects.toThrow(/已处理/u);
    const versions = await store.listOutlines(workId, 'L2');
    expect(versions).toHaveLength(2);
  });

  it('不存在的提案报「不存在」而不是静默返回', async () => {
    await expect(
      store.decideOutlineChange('00000000-0000-4000-8000-000000000000', { decision: 'accept' }),
    ).rejects.toThrow(/不存在/u);
  });
});
