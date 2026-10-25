/**
 * 从本书章节抽档案（`source=own`）真库集成测试。
 *
 * 为什么必须真库：这条路的关键行为都在 SQL 与约束上——
 * ① 只取 `current_version_id` 指向的当前版本（不读历史版本、不读已删章）；
 * ② `archives.ref_id` 必须为 NULL 且 `source_kind='own_manuscript'`，不能占用某本书的版本号；
 * ③ 没有正文时在**建任务前** 409，不能跑出一个空档案；
 * ④ 路由的两种入参（`source=own` / `source_kind=own_manuscript`）都归一到同一来源。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGateway, ChatRequest, ChatResult } from '@novel/ai-engine';
import { createAuthoringStore, createChapterStore, type PgPool } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { apiRoutes } from '../routes/api.route';
import { createAuthoringRuntime, type GatewayKind } from './runtime';

const logger = createLogger('archive-own-it', 'error');

const EXTRACTION = JSON.stringify({
  plotSummary: '沈砚在旧宅里翻出一封没有落款的信，信纸上有他母亲的字。',
  characters: [
    {
      name: '沈砚',
      role: '主角',
      identity: '旧宅继承人',
      traits: null,
      speech: null,
      firstChapterNo: 1,
      confidence: 0.9,
    },
  ],
  relations: [],
  world: [{ name: '旧宅', rule: '入夜后会多出一间房', taboo: null }],
  style: null,
});

function createArchiveGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'fake-own-archive',
    async streamChat(_request: ChatRequest): Promise<ChatResult> {
      return {
        text: EXTRACTION,
        usage: { tokensIn: 120, tokensOut: 70 },
        finishReason: 'stop',
        model: 'fake-own-archive',
        ttftMs: 1,
        durationMs: 2,
      };
    },
  } as unknown as ChatGateway;
}

function parse(res: { body: string }): { code: number | string; data: unknown; message: string } {
  return JSON.parse(res.body) as { code: number | string; data: unknown; message: string };
}

let db: TestDb;
let runtime: ReturnType<typeof createAuthoringRuntime>;
let app: FastifyInstance;
let dataDir = '';
let workId = '';
let emptyWorkId = '';

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-archive-own-'));
  const store = createAuthoringStore(db.pool as never);
  await store.putAppSettings({ exfiltrationAck: true });

  const work = await store.createWork({ title: '自有稿件抽档' });
  workId = work.work.id;
  const empty = await store.createWork({ title: '还没有正文' });
  emptyWorkId = empty.work.id;

  const chapters = createChapterStore(db.pool as PgPool);
  for (const [chapterNo, title, body] of [
    [1, '第一章 旧宅', '沈砚推开旧宅的门，门轴上落下一层灰。'],
    [2, '第二章 信', '信纸压在砚台下，落款处被人撕掉了。'],
  ] as const) {
    const chapter = await chapters.createChapter({ workId, chapterNo, title });
    await chapters.saveVersion({ chapterId: chapter.id, body, origin: 'human' });
  }

  runtime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: (kind: GatewayKind) => (kind === 'archive' ? createArchiveGateway() : null),
  });
  app = Fastify({ logger: false });
  await app.register(apiRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime?.drain();
  await app?.close();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('从本书章节抽档案', () => {
  it('① source=own：读当前版本，档案不挂书且标记 own_manuscript', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${workId}/archives`,
      payload: { source: 'own' },
    });
    expect(res.statusCode).toBe(202);
    const data = parse(res).data as { source: string; totalChapters: number };
    expect(data.source).toBe('own');
    expect(data.totalChapters).toBe(2);

    await runtime.drain();

    const step = await db.pool.query<{ ref_id: string | null; status: string }>(
      `SELECT ref_id, status FROM archive_extraction_steps
        WHERE run_id = (SELECT id FROM archive_extraction_runs WHERE work_id = $1 ORDER BY created_at DESC LIMIT 1)
        ORDER BY chapter_no`,
      [workId],
    );
    expect(step.rows.map((row) => row.status)).toEqual(['done', 'done']);
    expect(step.rows.every((row) => row.ref_id === null), '收据的 ref_id 不能填 workId').toBe(true);

    const archive = await db.pool.query<{
      ref_id: string | null;
      source_kind: string;
      version: number;
      plot_summary: string | null;
    }>(
      `SELECT ref_id, source_kind, version, plot_summary
         FROM archives WHERE work_id = $1 ORDER BY version DESC LIMIT 1`,
      [workId],
    );
    expect(archive.rows[0]?.ref_id).toBeNull();
    expect(archive.rows[0]?.source_kind).toBe('own_manuscript');
    expect(archive.rows[0]?.version).toBe(1);
    expect(archive.rows[0]?.plot_summary ?? '').toContain('沈砚');

    const characters = await db.pool.query<{ name: string }>(
      `SELECT name FROM archive_characters
        WHERE archive_id = (SELECT id FROM archives WHERE work_id = $1 ORDER BY version DESC LIMIT 1)`,
      [workId],
    );
    expect(characters.rows.map((row) => row.name)).toContain('沈砚');

    const ownLatest = await app.inject({
      method: 'GET',
      url: `/api/v1/works/${workId}/archives/latest?source=own`,
    });
    expect(ownLatest.statusCode).toBe(200);
    const ownData = parse(ownLatest).data as { sourceKind: string; refId: string | null };
    expect(ownData.sourceKind).toBe('own_manuscript');
    expect(ownData.refId).toBeNull();
  });

  it('② 没有正文时 409（source_kind=own_manuscript 同样归一），不落空档案', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${emptyWorkId}/archives`,
      payload: { source_kind: 'own_manuscript' },
    });
    expect(res.statusCode).toBe(409);
    expect(parse(res).message).toContain('正文');

    const count = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM archives WHERE work_id = $1',
      [emptyWorkId],
    );
    expect(Number(count.rows[0]?.n ?? 0)).toBe(0);
  });

  it('③ 不传 source 仍走参考书来源（无参与参考书 → 409）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/works/${emptyWorkId}/archives`,
    });
    expect(res.statusCode).toBe(409);
    expect(parse(res).message).toContain('参考书');
  });

  it('④ 自有稿件的实体提案 refId 为空（不冒充某本书）', async () => {
    const proposals = await runtime.listEntityProposals(workId);
    const items = proposals.items as { refId: string | null }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.refId === null)).toBe(true);
  });
});
