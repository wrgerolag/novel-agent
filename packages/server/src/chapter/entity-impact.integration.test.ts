/**
 * 设定 → 章节依赖反查（批次 6.4）：`POST /works/:id/entity-impact`。
 *
 * 三条口径：
 * 1) 正文命中看「当前版本」，历史版本不算；
 * 2) 章纲命中看最新 L2（已确认的优先）；
 * 3) 单字名不参与（否则整本书都算命中），宁可不给结论。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { createAuthoringStore, createChapterStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('entity-impact-it', 'error');

let db: TestDb;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';

async function seedChapter(no: number, body: string): Promise<void> {
  const chapters = createChapterStore(db.pool as never);
  const chapter = await chapters.createChapter({ workId, chapterNo: no, volumeNo: 1 });
  const version = await db.pool.query<{ id: string }>(
    `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
     VALUES ($1, 1, $2, $3, 'human') RETURNING id`,
    [chapter.id, body, body.length],
  );
  await db.pool.query('UPDATE chapters SET current_version_id = $2, word_count = $3 WHERE id = $1', [
    chapter.id,
    version.rows[0]?.id,
    body.length,
  ]);
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-entity-impact-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  const authoring = createAuthoringStore(db.pool as never);
  const chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '依赖测试作品' });
  workId = work.work.id;

  await seedChapter(1, '林晚推开门，屋里没有开灯。');
  await seedChapter(2, '雨下了一夜，谁也没来。');

  await authoring.createOutline({
    workId,
    level: 'L2',
    payload: null,
    chapters: [
      { chapterNo: 1, title: '第 1 章', events: ['周沉在档案馆发现第二份编号'] },
      { chapterNo: 2, title: '第 2 章', events: ['周沉把编号抄在手上'] },
      { chapterNo: 3, title: '第 3 章', events: ['空章'] },
    ],
  });

  runtime = createChapterRuntime({ config, logger, pool: db.pool as never, authoringStore: authoring, store: chapters });
  app = Fastify({ logger: false });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime.drain();
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('批次 6.4 设定影响面', () => {
  it('正文命中只算当前版本；章纲命中按最新 L2', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/entity-impact`,
      payload: {
        entities: [
          { id: 'e-lin', name: '林晚' },
          { id: 'e-zhou', name: '周沉' },
          { id: 'e-none', name: '不存在的人' },
        ],
      },
    });
    expect(response.statusCode).toBe(200);
    const data = (JSON.parse(response.body) as {
      data: { items: { id: string; chapters: { chapterNo: number; sources: string[] }[] }[] };
    }).data;

    const lin = data.items.find((item) => item.id === 'e-lin');
    expect(lin?.chapters).toEqual([{ chapterNo: 1, title: null, sources: ['body'] }]);

    // 章纲命中两章，且标记来源是 outline；第 3 章「空章」不含名字
    const zhou = data.items.find((item) => item.id === 'e-zhou');
    expect(zhou?.chapters.map((chapter) => chapter.chapterNo)).toEqual([1, 2]);
    expect(zhou?.chapters.every((chapter) => chapter.sources.includes('outline'))).toBe(true);

    const none = data.items.find((item) => item.id === 'e-none');
    expect(none?.chapters).toEqual([]);
  });

  it('单字名不参与反查（避免全书命中）', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/entity-impact`,
      payload: { entities: [{ id: 'e-short', name: '林' }] },
    });
    expect(response.statusCode).toBe(200);
    const data = (JSON.parse(response.body) as { data: { items: { chapters: unknown[] }[] } }).data;
    expect(data.items[0]?.chapters).toEqual([]);
  });

  it('entities 为空 → 400', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/entity-impact`,
      payload: { entities: [] },
    });
    expect(response.statusCode).toBe(400);
  });

  it('6.4 补漏：标记受影响章节待复核，只加 stale 标记不改正文', async () => {
    const before = await db.pool.query<{ id: string; body: string }>(
      `SELECT c.id, v.body FROM chapters c JOIN chapter_versions v ON v.id = c.current_version_id
        WHERE c.work_id = $1 ORDER BY c.chapter_no`,
      [workId],
    );
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/entity-impact/mark-stale`,
      payload: { entities: [{ id: 'e-lin', name: '林晚' }, { id: 'e-zhou', name: '周沉' }] },
    });
    expect(response.statusCode).toBe(200);
    expect((JSON.parse(response.body) as { data: { marked: number } }).data.marked).toBe(2);

    const chapters = await createChapterStore(db.pool as never).listChapters(workId);
    expect(chapters.items.filter((chapter) => chapter.staleAt != null).map((chapter) => chapter.chapterNo)).toEqual([1, 2]);

    // 正文一个字节都没变
    const after = await db.pool.query<{ id: string; body: string }>(
      `SELECT c.id, v.body FROM chapters c JOIN chapter_versions v ON v.id = c.current_version_id
        WHERE c.work_id = $1 ORDER BY c.chapter_no`,
      [workId],
    );
    expect(after.rows).toEqual(before.rows);
  });
});
