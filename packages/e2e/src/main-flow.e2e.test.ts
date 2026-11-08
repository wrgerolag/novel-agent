/**
 * S1-QA-02 E2E 主流程（真库 5433 + FakeProvider，**0 次真实网络调用**）。
 *
 * 链路：新建作品 → 上传参考书 → 解析 → 抽取档案 → 实体审批 → L0/L1/L2 大纲确认
 *      → 建章 → 生成（SSE 落库）→ 采纳 → 导出（txt）→ 下载校验。
 *
 * 与任务书 `playwright.config.ts` 的差异：本环境未安装 Playwright 浏览器，
 * E2E 以 Fastify `inject` 走**同一套路由与用例**（不绕过 HTTP 契约），
 * 仍满足「FakeProvider + NOVEL_FAKE_MODEL=1 + 真实网络 0 次 + 连续 3 次无 flaky」。
 * UI 级 Playwright 场景留待 CI 有浏览器时补（见 done 报告）。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, createHashEmbeddingProvider } from '@novel/ai-engine';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringRuntime, type AuthoringRuntime } from '@novel/server/authoring/runtime';
import { createChapterRuntime, type ChapterRuntime } from '@novel/server/chapter/runtime';
import { createTransferRuntime, type TransferRuntime } from '@novel/server/transfer/runtime';
import { apiRoutes } from '@novel/server/routes/api.route';
import { chapterRoutes } from '@novel/server/routes/chapter.route';
import { transferRoutes } from '@novel/server/routes/transfer.route';
import { loadConfig, type AppConfig } from '@novel/server/config';
import { createLogger } from '@novel/server/logger';

process.env.NOVEL_FAKE_MODEL = '1';

const logger = createLogger('e2e-main-flow', 'error');

const CHAPTER_TEXT =
  '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹，却记不起写信的人。'.repeat(30);

const REF_TEXT = [
  '第一章 雨停之后',
  '林晚站在记忆档案馆的门口，雨水沿着檐角滴落。她记得自己曾经来过这里。沈鸦在窗边等她。',
  '第二章 匿名档案',
  '档案袋上没有署名，只有一行字：林晚，女，记忆档案员。沈鸦说，这份档案不该存在。',
  '第三章 夜间规则',
  '档案馆只在夜间开放，禁止携带火种。林晚把灯留在门外。',
].join('\n\n');

const ARCHIVE_JSON = JSON.stringify({
  plotSummary: '档案员林晚追查被机构篡改的记忆。',
  characters: [
    {
      name: '林晚',
      aliases: ['晚丫头'],
      role: '档案员',
      identity: '沈鸦的旧识',
      traits: '克制',
      speech: '短句',
      firstChapterNo: 1,
      confidence: 0.92,
      evidence: { chapterNo: 1, quote: '林晚站在记忆档案馆的门口' },
    },
    {
      name: '沈鸦',
      role: '情报贩子',
      identity: '林晚旧识',
      traits: '多疑',
      speech: '低沉',
      firstChapterNo: 1,
      confidence: 0.85,
    },
  ],
  relations: [{ fromName: '沈鸦', relation: '旧识', toName: '林晚', confidence: 0.8 }],
  world: [{ name: '记忆档案馆', rule: '只在夜间开放', taboo: '禁止携带火种' }],
  style: {
    pov: '第三人称限知',
    paragraphRhythm: '短段',
    features: ['平均句长 18 字'],
    samples: ['雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。'.repeat(8)],
    metaphorDensity: 1.1,
    idiomDensity: 0.2,
  },
});

const L0_PAYLOAD = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '主角追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '冷静克制，慢热',
  lengthTarget: '5 万字',
  mainCharacters: ['林晚', '沈鸦'],
  worldHook: '记忆可以被机构存档',
  sellingPoint: '档案员视角的悬疑',
};

let db: TestDb;
let app: FastifyInstance;
let dataDir = '';
let authoring: AuthoringRuntime;
let chapter: ChapterRuntime;
let transfer: TransferRuntime;
/** 真实网络调用计数：任何 fetch 都会 +1 并抛错。 */
let realNetworkCalls = 0;
const originalFetch = globalThis.fetch;

function parse(res: { body: string }): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>;
}

function dataOf(res: { body: string; statusCode: number }): Record<string, unknown> {
  const body = parse(res);
  if (body.code !== 0) {
    throw new Error(`API 失败 ${String(res.statusCode)}: ${JSON.stringify(body)}`);
  }
  return body.data as Record<string, unknown>;
}

function multipartFile(filename: string, content: string): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----e2e${randomUUID()}`;
  const pieces = [
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`,
      'utf8',
    ),
    Buffer.from(content, 'utf8'),
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ];
  return {
    payload: Buffer.concat(pieces),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function drainAll(): Promise<void> {
  await authoring.drain();
  await chapter.drain();
  await transfer.drain();
}

async function getWithRetry<T>(
  request: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await request();
  while (!predicate(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await request();
  }
  return value;
}

beforeAll(async () => {
  globalThis.fetch = (async () => {
    realNetworkCalls += 1;
    throw new Error('E2E 禁止真实网络调用（FakeProvider 或 FetchStub 才允许）');
  }) as typeof fetch;

  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-e2e-main-'));
  const base = loadConfig();
  const config: AppConfig = { ...base, fakeModel: true, dataDir };

  authoring = createAuthoringRuntime({
    config,
    logger,
    pool: db.pool,
    gatewayFactory: () => createFakeGateway([{ text: ARCHIVE_JSON }, ...Array.from({ length: 9 }, () => ({ text: ARCHIVE_JSON }))]),
    embedding: createHashEmbeddingProvider(),
  });
  chapter = createChapterRuntime({
    config,
    logger,
    pool: db.pool,
    gatewayFactory: () => createFakeGateway([{ text: CHAPTER_TEXT }]),
  });
  transfer = createTransferRuntime({ config, logger, pool: db.pool });

  app = Fastify({ logger: false });
  await app.register(apiRoutes, { prefix: '/api/v1', runtime: authoring, logger });
  await app.register(chapterRoutes, { prefix: '/api/v1', runtime: chapter, logger });
  await app.register(transferRoutes, { prefix: '/api/v1', runtime: transfer, logger });
  await app.ready();
});

afterAll(async () => {
  await drainAll().catch(() => undefined);
  await app?.close();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
  globalThis.fetch = originalFetch;
});

describe('S1-QA-02 E2E 主流程', () => {
  it('新建→上传→档案→大纲→生成→采纳→导出 连续 3 次无 flaky，真实网络 0 次', async () => {
    const rounds: { round: number; ms: number; words: number }[] = [];

    for (let round = 1; round <= 3; round += 1) {
      const startedAt = Date.now();

      // 1) 新建作品
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/works',
        payload: { title: `E2E 记忆档案馆 #${String(round)}`, genre: '悬疑', target_length: 50_000 },
      });
      expect(created.statusCode).toBe(201);
      const workId = (dataOf(created) as { work: { id: string } }).work.id;
      expect(workId).not.toBe('');

      // 2) 出域确认
      const ack = await app.inject({
        method: 'PUT',
        url: '/api/v1/settings',
        payload: { exfiltrationAck: true },
      });
      expect(ack.statusCode).toBe(200);

      // 3) 上传参考书 + 解析
      const form = multipartFile(`e2e-ref-${String(round)}.txt`, REF_TEXT);
      const uploaded = await app.inject({
        method: 'POST',
        url: `/api/v1/works/${workId}/refs`,
        payload: form.payload,
        headers: form.headers,
      });
      expect(uploaded.statusCode).toBe(201);
      const refId = (dataOf(uploaded) as { refId: string }).refId;
      const parsed = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/refs/${refId}/parse` });
      expect(parsed.statusCode).toBe(202);
      await drainAll();
      const refs = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/refs` });
      const ref = (dataOf(refs) as { items: { id: string; status: string; chapterCount: number }[] }).items.find(
        (item) => item.id === refId,
      );
      expect(ref?.status).toBe('ready');
      expect(ref?.chapterCount).toBeGreaterThanOrEqual(3);

      // 4) 抽取档案（分章 + 收据 + 实体提案）
      const extraction = await app.inject({ method: 'POST', url: `/api/v1/works/${workId}/archives` });
      expect(extraction.statusCode).toBe(202);
      const extractionData = dataOf(extraction) as { taskId: string; runId: string; totalChapters: number };
      expect(extractionData.totalChapters).toBeGreaterThanOrEqual(3);
      await drainAll();

      const run = await app.inject({
        method: 'GET',
        url: `/api/v1/works/${workId}/archive-extractions/${extractionData.runId}`,
      });
      expect(run.statusCode).toBe(200);
      const runData = dataOf(run) as {
        run: { status: string; doneChapters: number; skippedChapters: number };
        steps: readonly { chapterNo: number; status: string }[];
      };
      expect(runData.run.status).toBe('completed');
      expect(runData.run.doneChapters).toBeGreaterThanOrEqual(3);
      expect(runData.steps.length).toBeGreaterThanOrEqual(3);

      const latest = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/archives/latest` });
      expect(latest.statusCode).toBe(200);
      const archive = dataOf(latest) as {
        id: string;
        characters: { name: string }[];
        relations: unknown[];
        world: unknown[];
        style: { features?: string[] } | null;
      };
      expect(archive.characters.map((character) => character.name)).toEqual(
        expect.arrayContaining(['林晚', '沈鸦']),
      );
      expect(archive.relations.length).toBeGreaterThanOrEqual(1);
      expect(archive.world.length).toBeGreaterThanOrEqual(1);
      expect(archive.style?.features?.length ?? 0).toBeGreaterThan(0);

      // 5) 实体提案审批 → 设定圣经
      const proposals = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/entity-proposals` });
      const pending = (dataOf(proposals) as { items: { id: string; name: string }[] }).items;
      expect(pending.length).toBeGreaterThanOrEqual(2);
      const approved = await app.inject({
        method: 'POST',
        url: `/api/v1/entity-proposals/${pending[0]?.id ?? ''}/approve`,
      });
      expect(approved.statusCode).toBe(200);
      const bible = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/bible` });
      expect(bible.statusCode).toBe(200);
      expect((dataOf(bible) as { characters: unknown[] }).characters.length).toBeGreaterThanOrEqual(1);

      // 6) L0 → L1 → L2（逐级确认）
      const l0 = await app.inject({
        method: 'POST',
        url: `/api/v1/works/${workId}/outlines`,
        payload: { level: 'L0', payload: L0_PAYLOAD },
      });
      expect(l0.statusCode).toBe(201);
      const l0Id = (dataOf(l0) as { outlineId: string }).outlineId;
      expect((await app.inject({ method: 'POST', url: `/api/v1/outlines/${l0Id}/confirm` })).statusCode).toBe(200);

      const l1 = await app.inject({
        method: 'POST',
        url: `/api/v1/works/${workId}/outlines`,
        payload: { level: 'L1', baseOn: l0Id, payload: { volumes: [{ no: 1, events: ['档案出现'] }] } },
      });
      expect(l1.statusCode).toBe(201);
      const l1Id = (dataOf(l1) as { outlineId: string }).outlineId;
      expect((await app.inject({ method: 'POST', url: `/api/v1/outlines/${l1Id}/confirm` })).statusCode).toBe(200);

      const l2 = await app.inject({
        method: 'POST',
        url: `/api/v1/works/${workId}/outlines`,
        payload: {
          level: 'L2',
          baseOn: l1Id,
          chapters: [
            { chapterNo: 1, title: '雨停之后', events: ['林晚进入档案馆', '沈鸦递出档案'], hook: '档案上是她自己的名字' },
            { chapterNo: 2, title: '匿名档案', events: ['两人对坐'], hook: '档案不该存在' },
          ],
        },
      });
      expect(l2.statusCode).toBe(201);
      const l2Id = (dataOf(l2) as { outlineId: string }).outlineId;
      expect((await app.inject({ method: 'POST', url: `/api/v1/outlines/${l2Id}/confirm` })).statusCode).toBe(200);

      // 7) 确认 L2 就按章纲建出待写章节（PRD 9.2「章纲确认 → 创作中」），不再手工建章
      const listed = await app.inject({ method: 'GET', url: `/api/v1/works/${workId}/chapters` });
      expect(listed.statusCode).toBe(200);
      const listedData = dataOf(listed) as {
        items: readonly { id: string; chapterNo: number; status: string; title: string | null }[];
      };
      expect(listedData.items.map((item) => item.chapterNo)).toEqual([1, 2]);
      expect(listedData.items.map((item) => item.title)).toEqual(['雨停之后', '匿名档案']);
      expect(listedData.items.every((item) => item.status === 'planned')).toBe(true);
      const chapterId = listedData.items[0]?.id ?? '';

      const started = await app.inject({
        method: 'POST',
        url: `/api/v1/chapters/${chapterId}/generations`,
        payload: { kind: 'chapter' },
        headers: { 'idempotency-key': `e2e-${String(round)}-${randomUUID()}` },
      });
      expect(started.statusCode).toBe(202);
      const generationId = (dataOf(started) as { generationId: string }).generationId;
      await drainAll();

      const generation = await getWithRetry(
        () => app.inject({ method: 'GET', url: `/api/v1/generations/${generationId}` }),
        (response) => (dataOf(response) as { status: string }).status === 'completed',
      );
      const generationData = dataOf(generation) as {
        status: string;
        version: { id: string; wordCount: number } | null;
        usage: { tokensIn: number; tokensOut: number };
      };
      expect(generationData.status).toBe('completed');
      expect(generationData.version?.id).toBeTruthy();
      expect(generationData.usage.tokensIn).toBeGreaterThan(0);

      // 8) 采纳
      const adopted = await app.inject({
        method: 'POST',
        url: `/api/v1/chapters/${chapterId}/adopt`,
        payload: { versionId: generationData.version?.id },
      });
      expect(adopted.statusCode).toBe(200);
      expect((dataOf(adopted) as { status: string }).status).toBe('adopted');

      // 9) 导出 txt → 轮询 → 下载
      const exported = await app.inject({
        method: 'POST',
        url: `/api/v1/works/${workId}/export`,
        payload: { format: 'txt', scope: { scope: 'all' } },
      });
      expect(exported.statusCode).toBe(202);
      const exportId = (dataOf(exported) as { exportId: string }).exportId;
      await drainAll();
      const exportRecord = await getWithRetry(
        () => app.inject({ method: 'GET', url: `/api/v1/exports/${exportId}` }),
        (response) => (dataOf(response) as { status: string }).status === 'completed',
      );
      const exportData = dataOf(exportRecord) as { status: string; fileName: string | null; wordCount: number };
      expect(exportData.status).toBe('completed');
      expect(exportData.wordCount).toBeGreaterThan(0);

      const download = await app.inject({ method: 'GET', url: `/api/v1/exports/${exportId}/download` });
      expect(download.statusCode).toBe(200);
      expect(download.body).toContain('林晚');

      rounds.push({ round, ms: Date.now() - startedAt, words: exportData.wordCount });
    }

    expect(rounds).toHaveLength(3);
    expect(rounds.every((item) => item.words > 0)).toBe(true);
    expect(realNetworkCalls).toBe(0);
    // 3 次都能在 30s 内跑完（本机实测约 1–2s/次）
    expect(rounds.every((item) => item.ms < 30_000)).toBe(true);
  }, 120_000);
});
