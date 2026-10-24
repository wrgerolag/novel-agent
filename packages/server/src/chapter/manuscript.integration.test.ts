/**
 * 通读模式接口（批次 7.2）：`GET /works/:id/manuscript` 分页取当前版本正文。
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

const logger = createLogger('manuscript-api-it', 'error');

let db: TestDb;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-manuscript-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  const authoring = createAuthoringStore(db.pool as never);
  const chapters = createChapterStore(db.pool as never);
  const work = await authoring.createWork({ title: '通读作品' });
  workId = work.work.id;

  for (let no = 1; no <= 3; no += 1) {
    const chapter = await chapters.createChapter({ workId, chapterNo: no, volumeNo: 1, title: `标题${String(no)}` });
    await chapters.saveVersion({ chapterId: chapter.id, body: `第${String(no)}章正文。`, origin: 'human' });
  }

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

describe('批次 7.2 通读分页', () => {
  it('按章号分页，返回下一批起点；到底时 nextFromChapterNo 为 null', async () => {
    const first = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/manuscript?limit=2` });
    expect(first.statusCode).toBe(200);
    const page1 = (JSON.parse(first.body) as {
      data: { items: { chapterNo: number; body: string }[]; nextFromChapterNo: number | null };
    }).data;
    expect(page1.items.map((item) => item.chapterNo)).toEqual([1, 2]);
    expect(page1.items[0]?.body).toBe('第1章正文。');
    expect(page1.nextFromChapterNo).toBe(3);

    const second = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/manuscript?fromChapterNo=3&limit=2` });
    const page2 = (JSON.parse(second.body) as {
      data: { items: { chapterNo: number }[]; nextFromChapterNo: number | null };
    }).data;
    expect(page2.items.map((item) => item.chapterNo)).toEqual([3]);
    expect(page2.nextFromChapterNo).toBeNull();
  });

  it('limit 非法 → 400', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/manuscript?limit=abc` });
    expect(response.statusCode).toBe(400);
  });
});
