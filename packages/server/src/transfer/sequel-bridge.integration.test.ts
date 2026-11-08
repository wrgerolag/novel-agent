/**
 * 续写桥接（批次 A）：把库内参考书的正文落地成作品自有章节，并打通章号偏移。
 *
 * 必须用真库才能证的事：
 * ① 落地写的是 `chapters` + `chapter_versions(origin='import')`——生成期的
 *    `previous_chapter`/`summary`/`recall` 三段只认这两张表，认 refs 就等于没前文；
 * ② `role='content'` 过滤生效（感言不算正文，落地完工作台会多出一章无法生成的空章）；
 * ③ 重复点击不产生第二个版本（幂等靠章号集合，不靠 DB 报错回滚）；
 * ④ 已有 AI 正文的作品拒绝混源落地；
 * ⑤ 落地后 L2 章纲从第 3 章起 → `materializeChaptersFromOutline` 只补新章，原文一字不动；
 * ⑥ 改前面章节不会把落地稿标成 stale（stale 的语义是「派生产物要重看」，原文不是派生的）。
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAuthoringStore,
  createChapterStore,
  type AuthoringStore,
  type ChapterStore,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiError } from '../api/errors';
import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime, type AuthoringRuntime } from '../authoring/runtime';
import { createTransferRuntime, type TransferRuntime } from './runtime';

const logger = createLogger('sequel-bridge-it', 'error');

/** 三章正文 + 一章「上架感言」（感言不是正文，落地时必须排除）。 */
function sourceBook(): string {
  const a = '沈砚把档案推到桌角，烛芯爆了一下。'.repeat(12);
  const b = '渡口的灯灭了三夜，第四夜有人看见它自己亮了。'.repeat(12);
  const c = '她把名字划掉，划到第三遍才想起那本来就是错写的。'.repeat(12);
  return [
    '第一章 归档',
    a,
    '第二章 渡口',
    b,
    '第三章 划掉的名字',
    c,
    '上架感言 谢谢大家支持',
    '这本书能写完要多亏各位每晚的点灯。'.repeat(6),
  ].join('\n') + '\n';
}

let db: TestDb;
let store: AuthoringStore;
let chapters: ChapterStore;
let authoring: AuthoringRuntime;
let transfer: TransferRuntime;
let dataDir = '';
let refId = '';

async function countOf(sql: string, params: readonly unknown[] = []): Promise<number> {
  const rows = await db.pool.query<{ n: string }>(sql, params as unknown[]);
  return Number(rows.rows[0]?.n ?? '0');
}

async function rejectWith(action: () => Promise<unknown>): Promise<ApiError> {
  try {
    await action();
  } catch (error) {
    return error as ApiError;
  }
  throw new Error('预期抛错，但调用成功了');
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-sequel-'));
  store = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });
  const config = { ...loadConfig(), fakeModel: true, dataDir };
  authoring = createAuthoringRuntime({ config, logger, pool: db.pool as never });
  transfer = createTransferRuntime({ config, logger, pool: db.pool as never });

  // 书走真实入库路径（解析 + 切章 + 嵌入），与素材池里的存量书同构
  const host = await store.createWork({ title: '落地主机' });
  const dir = join(dataDir, 'books');
  await mkdir(dir, { recursive: true });
  const path = join(dir, '夜航船.txt');
  const text = sourceBook();
  await writeFile(path, new TextEncoder().encode(text));
  const created = (await authoring.createRef({
    workId: host.work.id,
    filePath: path,
    fileName: '夜航船.txt',
    sizeBytes: Buffer.byteLength(text),
    title: '夜航船',
  })) as { refId: string };
  await authoring.startRefParse(host.work.id, created.refId);
  await authoring.drain();
  refId = created.refId;
});

afterAll(async () => {
  await authoring?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 落地为作品自有正文', () => {
  it('只落正文章、章号连续、版本来源是 import，并写下续写来源', async () => {
    const work = await store.createWork({ title: '续写-夜航船二' });
    const result = await transfer.materializeManuscriptFromRef(work.work.id, refId);

    expect(result.created).toBe(3);
    expect(result.sourceTitle).toBe('夜航船');
    expect(result.maxChapterNo).toBe(3);
    expect(result.requiresOwnArchive).toBe(true);

    const list = await chapters.listManuscript({ workId: work.work.id, limit: 50 });
    expect(list.map((item) => item.chapterNo)).toEqual([1, 2, 3]);
    expect(list.map((item) => item.title)).toEqual(['第一章 归档', '第二章 渡口', '第三章 划掉的名字']);

    // 正文确实落在 chapter_versions 上（listManuscript 取的就是 current_version 的那一版）
    expect(list[0]?.body).toContain('沈砚把档案推到桌角');
    expect(list[1]?.body).toContain('渡口的灯灭了三夜');
    expect(list[2]?.body).toContain('她把名字划掉');
    expect((await store.getManuscriptSummary(work.work.id)).importedCount).toBe(3);
    // 感言绝不能进来：它没有剧情，落地完工作台会多一章无法生成的空章
    const bodies = await db.pool.query<{ body: string }>(
      `SELECT v.body FROM chapters c JOIN chapter_versions v ON v.id = c.current_version_id
        WHERE c.work_id = $1`,
      [work.work.id],
    );
    expect(bodies.rows.every((row) => !row.body.includes('谢谢大家支持'))).toBe(true);

    const loaded = await store.getWork(work.work.id);
    expect(loaded?.originKind).toBe('sequel');
    expect(loaded?.sequelSource?.kind).toBe('ref');
    expect(loaded?.sequelSource?.refId).toBe(refId);
    expect(loaded?.sequelSource?.maxChapterNo).toBe(3);

    const summary = await store.getManuscriptSummary(work.work.id);
    expect(summary).toMatchObject({ chapterCount: 3, maxChapterNo: 3, lastBodyChapterNo: 3, importedCount: 3 });
  });

  it('取到最后一章的结尾片段作为文风基准（续写约束块要用它）', async () => {
    const work = await store.createWork({ title: '续写-取尾' });
    await transfer.materializeManuscriptFromRef(work.work.id, refId);
    const tail = await store.getManuscriptTail(work.work.id, 40);
    expect(tail).not.toBeNull();
    expect((tail ?? '').length).toBeLessThanOrEqual(40);
    expect(tail).toContain('她把名字划掉');
    expect(await store.getManuscriptTail((await store.createWork({ title: '空作品' })).work.id, 40)).toBeNull();
  });
});

describe('② 幂等重跑', () => {
  it('第二次一条不建、不产生第二个版本', async () => {
    const work = await store.createWork({ title: '续写-重跑' });
    const first = await transfer.materializeManuscriptFromRef(work.work.id, refId);
    const versionsBefore = await countOf(
      `SELECT count(*)::text AS n FROM chapter_versions v JOIN chapters c ON c.id = v.chapter_id WHERE c.work_id = $1`,
      [work.work.id],
    );
    const again = await transfer.materializeManuscriptFromRef(work.work.id, refId);

    expect(first.created).toBe(3);
    expect(again.created).toBe(0);
    expect(again.skipped).toBe(3);
    expect(again.maxChapterNo).toBe(3);
    expect(
      await countOf(
        `SELECT count(*)::text AS n FROM chapter_versions v JOIN chapters c ON c.id = v.chapter_id WHERE c.work_id = $1`,
        [work.work.id],
      ),
    ).toBe(versionsBefore);
  });
});

describe('③ 拒绝混源与未就绪', () => {
  it('已有 AI 正文的作品不能落地别人的书', async () => {
    const work = await store.createWork({ title: '续写-已有正文' });
    const created = await chapters.createChapter({ workId: work.work.id, chapterNo: 1, title: '自写第一章' });
    await chapters.saveVersion({ chapterId: created.id, body: '这是我自己写的开头。'.repeat(20), origin: 'human' });
    const error = await rejectWith(() => transfer.materializeManuscriptFromRef(work.work.id, refId));
    expect(error.httpStatus).toBe(409);
    expect(error.message).toContain('已有 1 章正文');
  });

  it('没落地的书仍然是书：落地是复制正文，不把源书挂成参考书（不占每作品 10 本的名额）', async () => {
    const work = await store.createWork({ title: '续写-不占名额' });
    await transfer.materializeManuscriptFromRef(work.work.id, refId);
    const refs = await store.listRefs(work.work.id);
    expect(refs).toHaveLength(0);
  });

  it('作者自己先把源书挂上了：落地会把它退出参与集合（同一本书不能既当前文又当范本）', async () => {
    const work = await store.createWork({ title: '续写-挂过源书' });
    const attached = await authoring.attachRef(work.work.id, refId);
    expect(attached.participate).toBe(true);

    const result = await transfer.materializeManuscriptFromRef(work.work.id, refId);
    expect(result.sourceStoppedParticipating).toBe(true);

    const refs = await store.listRefs(work.work.id);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.participate).toBe(false);
  });

  it('未解析完成的书直接拒绝', async () => {
    const work = await store.createWork({ title: '续写-未解析' });
    const host = (await store.listWorks({ limit: 1 })).items[0]?.id ?? '';
    const path = join(dataDir, 'pending.txt');
    await writeFile(path, new TextEncoder().encode('第一章 没解析\n正文在这里。'));
    const created = (await authoring.createRef({
      workId: host,
      filePath: path,
      fileName: 'pending.txt',
      sizeBytes: 20,
      title: '没解析的书',
    })) as { refId: string };
    const error = await rejectWith(() => transfer.materializeManuscriptFromRef(work.work.id, created.refId));
    expect(error.httpStatus).toBe(409);
    expect(error.message).toContain('尚未解析完成');
  });
});

describe('④ 章号偏移打通到落成章节', () => {
  it('L2 从第 4 章起 → 只新建 4/5 两章，原文三章一字不动', async () => {
    const work = await store.createWork({ title: '续写-落成章节' });
    await transfer.materializeManuscriptFromRef(work.work.id, refId);
    const before = await db.pool.query<{ body: string }>(
      `SELECT v.body FROM chapters c JOIN chapter_versions v ON v.id = c.current_version_id
        WHERE c.work_id = $1 AND c.chapter_no = 2`,
      [work.work.id],
    );

    const l0 = await store.createOutline({ workId: work.work.id, level: 'L0', payload: { theme: '续' } });
    await store.confirmOutline(l0.id);
    const l1 = await store.createOutline({
      workId: work.work.id,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ no: 1, title: '第二程', chapterFrom: 4, chapterTo: 5 }] },
    });
    await store.confirmOutline(l1.id);
    const l2 = await store.createOutline({
      workId: work.work.id,
      level: 'L2',
      parentId: l1.id,
      payload: {},
      chapters: [
        { chapterNo: 4, title: '重亮的灯', wordTarget: 4000 },
        { chapterNo: 5, title: '第四夜', wordTarget: 4000 },
      ],
    });
    await store.confirmOutline(l2.id);

    const result = await store.materializeChaptersFromOutline(l2.id);
    expect(result.outlineChapterCount).toBe(2);
    expect(result.created.map((item) => item.chapterNo)).toEqual([4, 5]);
    expect((await store.getManuscriptSummary(work.work.id)).maxChapterNo).toBe(5);

    const after = await db.pool.query<{ body: string }>(
      `SELECT v.body FROM chapters c JOIN chapter_versions v ON v.id = c.current_version_id
        WHERE c.work_id = $1 AND c.chapter_no = 2`,
      [work.work.id],
    );
    expect(after.rows[0]?.body).toBe(before.rows[0]?.body);
  });
});

describe('⑤ 落地稿不被标脏', () => {
  it('回退到第 1 章只标脏 AI 写的后续章，别人的原文永远不是「待重写」', async () => {
    const work = await store.createWork({ title: '续写-标脏豁免' });
    await transfer.materializeManuscriptFromRef(work.work.id, refId);
    const ai = await chapters.createChapter({ workId: work.work.id, chapterNo: 4, title: '我写的第四章' });
    await chapters.saveVersion({ chapterId: ai.id, body: '第四章我自己写的正文。'.repeat(12), origin: 'human' });

    const stale = await chapters.markChaptersStaleAfter(work.work.id, 1, 'chapter_rollback');
    expect(stale.map((item) => item.chapterNo)).toEqual([4]);
  });
});
