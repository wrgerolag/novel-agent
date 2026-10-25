/**
 * 续写接口（3.3 消费端）：模板四要素真的喂进去、结果不入版本、无模型时 503。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGateway, ChatRequest } from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('continuation-api-it', 'error');
const BODY = '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹。';

let db: TestDb;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';
let chapterId = '';
let replyText = '她合上抽屉，转身走进雨里。';
const requests: ChatRequest[] = [];

function gateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'writer',
    async streamChat(request: ChatRequest) {
      requests.push(request);
      return {
        text: replyText,
        usage: { tokensIn: 300, tokensOut: 120 },
        finishReason: 'stop',
        model: 'writer',
        ttftMs: null,
        durationMs: 3,
      };
    },
  };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-continuation-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  const authoring = createAuthoringStore(db.pool as never);
  const chapters = createChapterStore(db.pool as never);
  const work = await authoring.createWork({ title: '续写作品' });
  workId = work.work.id;
  const chapter = await chapters.createChapter({ workId, chapterNo: 1, volumeNo: 1, title: '雨夜' });
  chapterId = chapter.id;
  await chapters.saveVersion({ chapterId, body: BODY, origin: 'human' });

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    authoringStore: authoring,
    store: chapters,
    continuationGatewayFactory: () => gateway(),
  });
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

describe('3.3 续写', () => {
  it('把前情/改变/下一拍/结尾/字数渲染进模板，结果不入版本', async () => {
    const before = await db.pool.query<{ versions: number; generations: number }>(
      `SELECT (SELECT count(*)::int FROM chapter_versions v JOIN chapters c ON c.id = v.chapter_id WHERE c.work_id = $1) AS versions,
              (SELECT count(*)::int FROM generations g WHERE g.work_id = $1) AS generations`,
      [workId],
    );
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/continuation`,
      payload: {
        sceneChange: '林晚决定不再等周沉',
        nextBeat: '让钥匙第一次出现',
        summary: '她刚收到匿名档案',
        wordTarget: 500,
      },
    });
    expect(response.statusCode).toBe(200);
    const data = (JSON.parse(response.body) as { data: { text: string; wordTarget: number; versionId: null } }).data;
    expect(data.text).toContain('她合上抽屉');
    expect(data.wordTarget).toBe(500);
    expect(data.versionId).toBeNull();

    const prompt = requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(prompt).toContain('林晚决定不再等周沉');
    expect(prompt).toContain('让钥匙第一次出现');
    expect(prompt).toContain('她刚收到匿名档案');
    expect(prompt).toContain('雨落在旧档案馆的瓦上');
    expect(prompt).toContain('500');

    const after = await db.pool.query<{ versions: number; generations: number }>(
      `SELECT (SELECT count(*)::int FROM chapter_versions v JOIN chapters c ON c.id = v.chapter_id WHERE c.work_id = $1) AS versions,
              (SELECT count(*)::int FROM generations g WHERE g.work_id = $1) AS generations`,
      [workId],
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it('未配置写作模型 → 503 E_KEY_MISSING', async () => {
    const bare = createChapterRuntime({
      config: { ...loadConfig(), fakeModel: false, dataDir },
      logger,
      pool: db.pool as never,
      authoringStore: createAuthoringStore(db.pool as never),
      store: createChapterStore(db.pool as never),
    });
    const bareApp = Fastify({ logger: false });
    await bareApp.register(chapterRoutes, { prefix: '/api/v1', runtime: bare, logger });
    await bareApp.ready();
    const response = await bareApp.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/continuation`,
      payload: { wordTarget: 300 },
    });
    expect(response.statusCode).toBe(503);
    expect((JSON.parse(response.body) as { code: string }).code).toBe('E_KEY_MISSING');
    await bare.drain();
    await bareApp.close();
  });

  it('模型返回空文本 → 502 E_CONTINUATION_EMPTY', async () => {
    replyText = '   ';
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/continuation`,
      payload: { wordTarget: 300 },
    });
    expect(response.statusCode).toBe(502);
    expect((JSON.parse(response.body) as { code: string }).code).toBe('E_CONTINUATION_EMPTY');
    replyText = '她合上抽屉，转身走进雨里。';
  });
});
