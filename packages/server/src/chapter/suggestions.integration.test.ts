/**
 * 局部建议真库测试（批次 5）：`POST /chapters/:id/suggestions`。
 *
 * 三条硬口径：
 * 1) 候选**不写版本、不建 generation**（版本历史不能被候选污染）；
 * 2) 模板走版本库（0019 播种的 `L4.suggest_*`），渲染后不得残留 `{{}}`；
 * 3) 模型不返回 JSON 时逐行兜底，不能让作家看到空面板。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { createAuthoringStore, createChapterStore } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';
import type { ChatGateway, ChatRequest } from '@novel/ai-engine';

const logger = createLogger('suggestions-api-it', 'error');

let db: TestDb;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';
let chapterId = '';
let replyText = '';
const requests: ChatRequest[] = [];

function fakeGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'suggester',
    async streamChat(request: ChatRequest) {
      requests.push(request);
      return {
        text: replyText,
        usage: { tokensIn: 200, tokensOut: 80 },
        finishReason: 'stop',
        model: 'suggester',
        ttftMs: null,
        durationMs: 1,
      };
    },
  };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-suggestions-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  const authoring = createAuthoringStore(db.pool as never);
  const chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '建议测试作品' });
  workId = work.work.id;
  const chapter = await chapters.createChapter({ workId, chapterNo: 1, volumeNo: 1 });
  chapterId = chapter.id;
  await db.pool.query(
    `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
     VALUES ($1, 1, $2, 20, 'human')`,
    [chapterId, '他推开门，屋里没有人。她站在窗边，手里拿着一封信。'],
  );

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    authoringStore: authoring,
    store: chapters,
    reviserGatewayFactory: async () => fakeGateway(),
  });
  app = Fastify({ logger: false });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

beforeEach(() => {
  requests.length = 0;
  replyText = '';
});

afterAll(async () => {
  await runtime.drain();
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

function dataOf(response: { body: string }): Record<string, unknown> {
  return (JSON.parse(response.body) as { data: Record<string, unknown> }).data;
}

async function counts(): Promise<{ generations: number; versions: number }> {
  const generations = await db.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM generations WHERE work_id = $1',
    [workId],
  );
  const versions = await db.pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM chapter_versions WHERE chapter_id = $1',
    [chapterId],
  );
  return { generations: generations.rows[0]?.n ?? 0, versions: versions.rows[0]?.n ?? 0 };
}

describe('局部建议（批次 5）', () => {
  it('下文走向：解析 JSON 候选，模板来自版本库，且不写版本/不建 generation', async () => {
    replyText = JSON.stringify({ items: ['她把信递过来。', '灯忽然灭了。', '门外响起第二个人。'] });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/suggestions`,
      payload: { mode: 'next_beats', selection: '她站在窗边，手里拿着一封信。' },
    });
    expect(response.statusCode).toBe(200);
    const data = dataOf(response);
    expect(data.items).toEqual(['她把信递过来。', '灯忽然灭了。', '门外响起第二个人。']);

    // 模板渲染：有选区、无占位符
    const prompt = requests[0]?.messages.map((message) => message.content).join('\n') ?? '';
    expect(prompt).toContain('她站在窗边，手里拿着一封信。');
    expect(prompt).toContain('下文走向');
    expect(prompt).not.toContain('{{');

    const after = await counts();
    expect(after.generations).toBe(0);
    expect(after.versions).toBe(1);
  });

  it('模型不吐 JSON 时逐行兜底，并去掉序号', async () => {
    replyText = '1. 她把信推回抽屉。\n2. 她说：这不是给你的。\n';
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/suggestions`,
      payload: { mode: 'rewrite_dialogue', selection: '她站在窗边，手里拿着一封信。' },
    });
    expect(response.statusCode).toBe(200);
    expect(dataOf(response).items).toEqual(['她把信推回抽屉。', '她说：这不是给你的。']);
  });

  it('mode 非法 / 选区过短 → 400，且不调用模型', async () => {
    const badMode = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/suggestions`,
      payload: { mode: 'polish', selection: '她站在窗边' },
    });
    expect(badMode.statusCode).toBe(400);

    const tooShort = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/suggestions`,
      payload: { mode: 'add_action', selection: '好' },
    });
    expect(tooShort.statusCode).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it('模型给空候选 → 502 E_SUGGEST_EMPTY，不返回空面板让作家猜', async () => {
    replyText = JSON.stringify({ items: [] });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/chapters/${chapterId}/suggestions`,
      payload: { mode: 'add_action', selection: '她站在窗边，手里拿着一封信。' },
    });
    expect(response.statusCode).toBe(502);
    expect((JSON.parse(response.body) as { code: string }).code).toBe('E_SUGGEST_EMPTY');
  });
});
