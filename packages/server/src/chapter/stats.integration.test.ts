/**
 * 统计接口真库测试（S2-UI-01）：`GET /works/:id/stats` 与 `usage_ledger` 同源、缓存节省可复算。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import {
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { chapterRoutes } from '../routes/chapter.route';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('stats-api-it', 'error');

let db: TestDb;
let repos: RepositorySet;
let runtime: ChapterRuntime;
let app: FastifyInstance;
let dataDir = '';
let workId = '';
let modelId = '';

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-stats-api-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  const authoring = createAuthoringStore(db.pool as never);
  const chapters = createChapterStore(db.pool as never);

  const work = await authoring.createWork({ title: '统计接口作品' });
  workId = work.work.id;

  const model = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'stats-model',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '9999',
    capabilities: { stream: true },
    status: 'verified',
    priority: 1,
  });
  modelId = model.id;
  // 未命中价 ¥2/1M，命中价 ¥0.5/1M → 每 1M 命中省 1.5 元（1_500_000 微元）
  await repos.prices.upsert({
    modelName: 'stats-model',
    inputPer1mMicro: 2_000_000n,
    outputPer1mMicro: 4_000_000n,
    cacheHitInputPer1mMicro: 500_000n,
  });

  const chapter = await chapters.createChapter({ workId, chapterNo: 1, volumeNo: 1 });
  const version = await db.pool.query<{ id: string }>(
    `INSERT INTO chapter_versions
       (chapter_id, version_no, body, word_count, origin, ai_char_count, human_edit_chars, human_edit_ratio)
     VALUES ($1, 1, $2, 60, 'mixed', 45, 15, 0.25) RETURNING id`,
    [chapter.id, '正文'.repeat(60)],
  );
  await db.pool.query('UPDATE chapters SET current_version_id = $2, word_count = 60 WHERE id = $1', [
    chapter.id,
    version.rows[0]?.id,
  ]);
  await db.pool.query(
    `INSERT INTO style_reports (chapter_id, metrics_json) VALUES ($1, $2::jsonb)`,
    [chapter.id, JSON.stringify({ charCount: 3000, negativeHits: 3 })],
  );

  await repos.usage.record({
    workId,
    chapterId: chapter.id,
    modelId,
    mode: 'byok',
    role: 'writer',
    tokensIn: 10_000,
    tokensOut: 4_000,
    cacheHitInputTokens: 6_000,
    cacheMissInputTokens: 4_000,
    costMicro: 30_000n,
  });
  await repos.usage.record({
    workId,
    modelId,
    mode: 'byok',
    role: 'memory',
    tokensIn: 2_000,
    tokensOut: 1_000,
    cacheHitInputTokens: 1_000,
    cacheMissInputTokens: 1_000,
    costMicro: 5_000n,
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

describe('S2-UI-01 统计接口', () => {
  it('7 项指标 + 用量拆分：数值与三表聚合一致，缓存节省可复算', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/stats` });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      code: number;
      data: {
        content: Record<string, unknown>;
        duration: { generations: number; avgDurationMs: number | null };
        style: { clicheDensityAvg: number; trend: { chapterNo: number; clicheDensity: number }[] };
        byVolume: { volumeNo: number; chapterCount: number; wordCount: number }[];
        usage: {
          totals: { costMicro: string; tokensIn: number };
          byRole: { role: string; costMicro: string }[];
          byModel: { modelName: string | null; cacheHitTokens: number }[];
          cacheSavingsMicro: string;
        };
      };
    };
    expect(body.code).toBe(0);
    const data = body.data;
    expect(data.content).toEqual({
      chapterCount: 1,
      wordCount: 60,
      aiCharCount: 45,
      humanEditChars: 15,
      humanEditRatio: 0.25,
    });
    expect(data.duration).toEqual({ generations: 0, avgDurationMs: null });
    expect(data.style.clicheDensityAvg).toBe(1);
    expect(data.style.trend[0]).toMatchObject({ chapterNo: 1, clicheDensity: 1 });
    expect(data.byVolume).toEqual([{ volumeNo: 1, chapterCount: 1, wordCount: 60 }]);

    expect(data.usage.totals.costMicro).toBe('35000');
    expect(data.usage.totals.tokensIn).toBe(12_000);
    expect(data.usage.byRole.map((row) => ({ role: row.role, cost: row.costMicro }))).toEqual([
      { role: 'memory', cost: '5000' },
      { role: 'writer', cost: '30000' },
    ]);
    // 命中 6000 + 1000 = 7000 token ×（2.0 − 0.5）元/1M = 10500 微元
    expect(data.usage.cacheSavingsMicro).toBe('10500');
  });

  it('按卷筛选生效：不存在的卷 → 全 0', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/stats?volumeNo=9`,
    });
    const data = (JSON.parse(response.body) as { data: { content: { chapterCount: number; wordCount: number } } }).data;
    expect(data.content.chapterCount).toBe(0);
    expect(data.content.wordCount).toBe(0);
  });

  it('时间参数非法 → 400', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/stats?from=not-a-date`,
    });
    expect(response.statusCode).toBe(400);
  });
});
