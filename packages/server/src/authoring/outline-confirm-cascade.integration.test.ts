/**
 * 确认 L2 的后果由运行时承担（不走 HTTP 也一样生效）。
 *
 * 审查里的原话：「确认 L2 自动建章的编排写在路由层，换个入口即断」。
 * 这一轮把建章 + 级联 + 状态推进全部搬进 `runtime.confirmOutline`，
 * 所以这里**故意不调路由**，只调运行时——路由再调一次也是同一份实现。
 * 顺带证明级联不是存储层的独角戏：真库上确认新版章纲之后，
 * 正文与章纲对不上的那一章确实带着 `outline_changed` 被标脏了。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, createHashEmbeddingProvider } from '@novel/ai-engine';
import { createAuthoringStore, type PgPool } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('outline-confirm-runtime-it', 'error');

/** runtime.confirmOutline 会校验 L0 十字段完整性，所以这里给的是合规载荷。 */
const L0_PAYLOAD = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '档案员追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '慢热',
  lengthTarget: '80 万字',
  mainCharacters: ['林晚', '周沉'],
  worldHook: '记忆可以实体化存档',
  sellingPoint: '档案员视角的悬疑',
};

let db: TestDb;
let authoring: ReturnType<typeof createAuthoringStore>;
let runtime: ReturnType<typeof createAuthoringRuntime>;

beforeAll(async () => {
  db = await withTestDb();
  authoring = createAuthoringStore(db.pool as never);
  await authoring.putAppSettings({ exfiltrationAck: true });
  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir: join(tmpdir(), 'novel-outline-confirm') },
    logger,
    pool: db.pool as unknown as PgPool,
    gatewayFactory: () => createFakeGateway([]),
    embedding: createHashEmbeddingProvider(),
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
});

async function confirmL2(
  workId: string,
  chapters: readonly { chapterNo: number; title: string; hook?: string }[],
): Promise<string> {
  const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0_PAYLOAD });
  await runtime.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ name: '卷一', chapterFrom: 1, chapterTo: 9 }] },
  });
  await runtime.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    payload: {},
    chapters: chapters.map((item) => ({ chapterNo: item.chapterNo, title: item.title, hook: item.hook ?? null })),
  });
  await runtime.confirmOutline(l2.id);
  return l2.id;
}

describe('① 运行时确认 L2 就把三件事做完', () => {
  it('建出待写章节 + 作品进创作中（原来建章只在路由里发生）', async () => {
    const created = await authoring.createWork({ title: '确认即建章' });
    const workId = created.work.id;
    await confirmL2(workId, [
      { chapterNo: 1, title: '渡口', hook: '一封信没有署名' },
      { chapterNo: 2, title: '讣告' },
    ]);

    const chapters = await db.pool.query<{ chapter_no: number; status: string }>(
      `SELECT chapter_no, status FROM chapters WHERE work_id = $1 AND deleted_at IS NULL ORDER BY chapter_no`,
      [workId],
    );
    expect(chapters.rows.map((row) => row.chapter_no)).toEqual([1, 2]);
    expect(chapters.rows.every((row) => row.status === 'planned')).toBe(true);

    const work = await authoring.getWork(workId);
    expect(work?.status).toBe('writing');
  });

  it('改纲后正文与章纲对不上的章被标脏，原因码是 outline_changed', async () => {
    const created = await authoring.createWork({ title: '确认即级联' });
    const workId = created.work.id;
    const firstOutlineId = await confirmL2(workId, [
      { chapterNo: 1, title: '渡口', hook: '第一版钩子' },
      { chapterNo: 2, title: '讣告', hook: '原写法' },
    ]);

    // 给第 2 章挂一条「已经写过正文」的记录并绑到第一版的章纲条目
    // （确认 L2 已经把 planned 章建出来了，这里只补正文，不再重复 INSERT）
    const bound = await db.pool.query<{ id: string; chapter_id: string }>(
      `SELECT oc.id, ch.id AS chapter_id
         FROM outline_chapters oc
         JOIN chapters ch ON ch.work_id = $2 AND ch.chapter_no = oc.chapter_no AND ch.deleted_at IS NULL
        WHERE oc.outline_id = $1 AND oc.chapter_no = 2`,
      [firstOutlineId, workId],
    );
    const boundRow = bound.rows[0] as { id: string; chapter_id: string };
    const chapterId = boundRow.chapter_id;
    await db.pool.query(
      `UPDATE chapters SET status = 'draft', word_count = 2000, outline_chapter_id = $2 WHERE id = $1`,
      [chapterId, boundRow.id],
    );
    const version = await db.pool.query<{ id: string }>(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, '正文。', 2000, 'ai') RETURNING id`,
      [chapterId],
    );
    await db.pool.query(`UPDATE chapters SET current_version_id = $2 WHERE id = $1`, [
      chapterId,
      version.rows[0]?.id,
    ]);

    // 作者改第 2 章的章纲，再走一次「确认」
    const l1 = await db.pool.query<{ id: string }>(
      `SELECT id FROM outlines WHERE work_id = $1 AND level = 'L1' AND status = 'confirmed'`,
      [workId],
    );
    const draftL2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.rows[0]?.id as string,
      payload: {},
      chapters: [
        { chapterNo: 1, title: '渡口', hook: '第一版钩子' },
        { chapterNo: 2, title: '讣告', hook: '改成：先亮身份再亮动机' },
      ],
    });
    const confirmed = await runtime.confirmOutline(draftL2.id);

    expect(confirmed.cascade).toMatchObject({ markedStale: 1 });
    const after = await db.pool.query<{ stale_reason: string | null; stale_at: string | null }>(
      'SELECT stale_reason, stale_at FROM chapters WHERE id = $1',
      [chapterId],
    );
    expect(after.rows[0]?.stale_reason).toBe('outline_changed');
    expect(after.rows[0]?.stale_at).not.toBeNull();
    // 第 1 章章纲一字没动，不该被拖着返工
    const untouched = await db.pool.query<{ stale_at: string | null }>(
      `SELECT ch.stale_at FROM chapters ch WHERE ch.work_id = $1 AND ch.chapter_no = 1`,
      [workId],
    );
    expect(untouched.rows[0]?.stale_at).toBeNull();
  });
});
