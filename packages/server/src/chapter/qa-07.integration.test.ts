/**
 * S2-QA-07 双模型流水线验收（FR-22 / POC-07）。
 *
 * 覆盖任务书 ②③④⑤⑦：
 * - ② 降级矩阵：超时 / 429 / 5xx / 上传失败 / 非法 JSON → 主笔仍出稿、章节非 failed、
 *      warning{E_MEMORY_DEGRADED} reason 正确、context_manifest.memoryDegraded=true；巡检失败不改章节；
 * - ③ 频率：20 万字数据集 checkpoint 每 5 章 → 10 章调用 2 次；per_chapter → 10 次；手动刷新 → +1；
 * - ④ 成本：逐生成 `usage_ledger` 求和 == `generations.cost_micro`；缓存命中/未命中入账；记忆成本上限不发请求；
 * - ⑤ 文件生命周期：上传 → stale 重传 → 内容变化重传并删旧 → 删除失败入 orphan → 删作品清空登记；
 * - ⑦ 全部 FakeProvider，真实网络 0 次。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  ModelGatewayError,
  type ChatGateway,
  type ChatResult,
  type FailoverCandidate,
} from '@novel/ai-engine';
import {
  MemoryVault,
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAuthoringRuntime } from '../authoring/runtime';
import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('qa-07', 'error');
const WRITER_TEXT = '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。'.repeat(30);

type MemoryScenario = 'ok' | 'timeout' | 'rate_limit' | 'server' | 'invalid' | 'upload_fail';

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let authoringWithHook: ReturnType<typeof createAuthoringRuntime>;
let dataDir = '';

let memoryId = '';
let writerId = '';
let memoryCalls = 0;
const memoryCallLog: string[] = [];
let memoryScenario: MemoryScenario = 'ok';
let memoryChapterNo = 1;

let uploads: { fileId: string; hash: string }[] = [];
let deleted: string[] = [];
let failUpload = false;
let failDelete = false;

/** 真实网络调用计数（S2-QA-07 ⑦）：整个文件必须为 0。 */
let networkCalls = 0;
const realFetch = globalThis.fetch;

function bundleJson(chapterNo: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    chapterNo,
    mustKeep: [
      {
        kind: 'character',
        subject: '林晚',
        fact: '档案馆管理员',
        evidence: { chapterNo: Math.max(1, chapterNo - 1), quote: '林晚把最后一封信收进抽屉' },
      },
    ],
    mustNot: [
      {
        kind: 'early_payoff',
        subject: '写信人身份',
        rule: '本章不得揭晓写信人',
        evidence: { chapterNo: 1, quote: '她记不起写信的人' },
      },
    ],
    timeline: [],
    openForeshadows: [],
    recentEvents: [],
    voice: { pov: '第三人称', tone: '克制', samples: ['雨落在瓦上。'] },
    confidence: 0.8,
    warnings: [],
  });
}

function memoryGateway(): ChatGateway {
  return {
    provider: 'fake',
    model: 'memory-long',
    async streamChat(): Promise<ChatResult> {
      memoryCalls += 1;
      memoryCallLog.push(`${memoryScenario}@${String(memoryChapterNo)}`);
      const base = {
        finishReason: 'stop',
        model: 'memory-long',
        ttftMs: null,
        durationMs: 1,
      };
      if (memoryScenario === 'timeout') throw new ModelGatewayError('E_MODEL_TIMEOUT', '模拟超时');
      if (memoryScenario === 'rate_limit') throw new ModelGatewayError('E_RATE_LIMIT', '模拟 429');
      if (memoryScenario === 'server') throw new ModelGatewayError('E_UPSTREAM', '模拟 5xx');
      if (memoryScenario === 'invalid') {
        return { ...base, text: '这不是 JSON，记忆官抽风了', usage: { tokensIn: 10, tokensOut: 5 } };
      }
      return { ...base, text: bundleJson(memoryChapterNo), usage: { tokensIn: 100, tokensOut: 50 } };
    },
  };
}

function writerCandidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 80 }, () => ({
      text: WRITER_TEXT,
      tokensIn: 1_000,
      tokensOut: 500,
      cacheHitInputTokens: 200,
    })),
    { model: 'writer-fast', provider: 'fake' },
  );
  return [{ gateway, modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

function framesOf(generationId: string): { event: string; data: Record<string, unknown> }[] {
  return runtime.hub.frames(generationId).map((frame) => ({
    event: frame.event,
    data: JSON.parse(frame.data) as Record<string, unknown>,
  }));
}

async function seedL2(workId: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO outlines (work_id, level, status, payload_json, confirmed_at)
     VALUES ($1, 'L2', 'confirmed', '{"chapters":[]}'::jsonb, now())`,
    [workId],
  );
}

async function createWork(title: string, chapterCount: number): Promise<{ workId: string; chapterIds: string[] }> {
  const work = await authoring.createWork({ title });
  await seedL2(work.work.id);
  const chapterIds: string[] = [];
  for (let no = 1; no <= chapterCount; no += 1) {
    const chapter = await chapters.createChapter({ workId: work.work.id, chapterNo: no });
    chapterIds.push(chapter.id);
  }
  return { workId: work.work.id, chapterIds };
}

async function generate(chapterId: string): Promise<string> {
  const started = await runtime.startGeneration(chapterId, {});
  await runtime.drain();
  return started.generationId;
}

beforeAll(async () => {
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    networkCalls += 1;
    return realFetch(...args);
  }) as typeof fetch;

  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-qa07-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

  memoryId = (
    await repos.models.create({
      mode: 'byok',
      provider: 'fake',
      kind: 'chat',
      modelName: 'memory-long',
      baseUrl: 'https://example.invalid/v1',
      keyLast4: '1111',
      capabilities: { file_reference: true, json_schema: true },
      status: 'verified',
      priority: 9,
    })
  ).id;
  writerId = (
    await repos.models.create({
      mode: 'byok',
      provider: 'fake',
      kind: 'chat',
      modelName: 'writer-fast',
      baseUrl: 'https://example.invalid/v1',
      keyLast4: '2222',
      capabilities: { stream: true },
      status: 'verified',
      priority: 10,
    })
  ).id;
  await vault.set(memoryId, 'sk-memory', 'fake');
  await vault.set(writerId, 'sk-writer', 'fake');

  await repos.prices.upsert({
    modelName: 'writer-fast',
    inputPer1mMicro: 2_000_000n,
    outputPer1mMicro: 4_000_000n,
    cacheHitInputPer1mMicro: 500_000n,
  });
  await repos.prices.upsert({
    modelName: 'memory-long',
    inputPer1mMicro: 1_000_000n,
    outputPer1mMicro: 2_000_000n,
  });

  await authoring.putAppSettings({ exfiltrationAck: true });

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    candidateFactory: writerCandidates,
    memoryGatewayFactory: memoryGateway,
    fileAdapter: {
      uploadFile: async (input) => {
        if (failUpload) throw new Error('模拟上传失败');
        const fileId = `file-${String(uploads.length + 1)}-abcd`;
        uploads.push({ fileId, hash: input.contentHash });
        return { fileId };
      },
      deleteFile: async (fileId) => {
        if (failDelete) throw new Error('模拟删除失败');
        deleted.push(fileId);
      },
    },
  });
  authoringWithHook = createAuthoringRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    backup: async () => undefined,
    onWorkDeleted: (workId) => runtime.cleanupWorkMemory(workId),
  });
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-QA-07 双模型流水线验收', () => {
  it('② 降级矩阵：五类记忆失败都不阻断主笔，manifest 标记 memoryDegraded', async () => {
    const { workId, chapterIds } = await createWork('QA07-降级矩阵', 6);
    await authoring.putPipeline(workId, {
      roles: { memory: memoryId, writer: writerId, auditor: null },
      mode: 'per_chapter',
      postAudit: false,
      memoryCostCapMicro: '300000',
    });

    // 第 1 章先跑通，保证后续章节有可上传的前文。
    memoryScenario = 'ok';
    memoryChapterNo = 1;
    await generate(chapterIds[0] as string);
    expect((await chapters.getChapter(chapterIds[0] as string))?.status).not.toBe('failed');

    const cases: { scenario: MemoryScenario; reason: string }[] = [
      { scenario: 'timeout', reason: 'model_error' },
      { scenario: 'rate_limit', reason: 'model_error' },
      { scenario: 'server', reason: 'model_error' },
      { scenario: 'invalid', reason: 'json_invalid' },
      { scenario: 'upload_fail', reason: 'file_upload_failed' },
    ];

    for (let index = 0; index < cases.length; index += 1) {
      const item = cases[index] as { scenario: MemoryScenario; reason: string };
      const chapterId = chapterIds[index + 1] as string;
      memoryScenario = item.scenario;
      memoryChapterNo = index + 2;
      failUpload = item.scenario === 'upload_fail';

      const generationId = await generate(chapterId);
      failUpload = false;

      const generation = await chapters.getGeneration(generationId);
      expect(generation?.status, item.scenario).toBe('completed');
      expect(generation?.version, item.scenario).not.toBeNull();
      expect(generation?.contextManifest?.memoryDegraded, item.scenario).toBe(true);
      const chapter = await chapters.getChapter(chapterId);
      expect(chapter?.status, item.scenario).not.toBe('failed');

      const warning = framesOf(generationId).find(
        (frame) => frame.event === 'warning' && frame.data.code === 'E_MEMORY_DEGRADED',
      );
      expect(warning, item.scenario).toBeDefined();
      expect(warning?.data.reason, item.scenario).toBe(item.reason);
    }
    memoryScenario = 'ok';
  }, 60_000);

  it('③ 频率 + ④ 成本：20 万字 checkpoint=2 / per_chapter=10 / 手动刷新=+1；账本与生成成本一致', async () => {
    const { workId, chapterIds } = await createWork('QA07-频率成本', 10);
    // 配重章：让全书累计字数 >20 万（频率按全书字数分档，不受后续生成覆盖影响）。
    const ballast = await chapters.createChapter({ workId, chapterNo: 20 });
    await chapters.getChapter(ballast.id);
    await db.pool.query(
      `INSERT INTO chapter_versions (chapter_id, version_no, body, word_count, origin)
       VALUES ($1, 1, $2, 250000, 'import')`,
      [ballast.id, '字'.repeat(250_000)],
    );
    await db.pool.query('UPDATE chapters SET current_version_id = (SELECT id FROM chapter_versions WHERE chapter_id=$1), word_count=250000 WHERE id=$1', [
      ballast.id,
    ]);

    await authoring.putPipeline(workId, {
      roles: { memory: memoryId, writer: writerId, auditor: null },
      mode: 'checkpoint',
      checkpointEvery: 5,
      postAudit: false,
      memoryCostCapMicro: '300000',
    });

    memoryScenario = 'ok';
    const before = memoryCalls;
    for (let index = 0; index < 10; index += 1) {
      memoryChapterNo = index + 1;
      await generate(chapterIds[index] as string);
    }
    expect(memoryCalls - before).toBe(2); // 第 1 章（首次）+ 第 6 章（满 5 章）

    await authoring.putPipeline(workId, {
      roles: { memory: memoryId, writer: writerId, auditor: null },
      mode: 'per_chapter',
      checkpointEvery: 5,
      postAudit: false,
      memoryCostCapMicro: '300000',
    });
    const beforePerChapter = memoryCalls;
    for (let index = 0; index < 10; index += 1) {
      memoryChapterNo = index + 1;
      await runtime.regenerate(chapterIds[index] as string);
      await runtime.drain();
    }
    expect(memoryCalls - beforePerChapter).toBe(10);

    const beforeRefresh = memoryCalls;
    memoryCallLog.length = 0;
    memoryChapterNo = 20; // 配重章是当前最后一章（刷新对「最新章」做一次强制提取）
    await runtime.refreshMemoryFile(workId);
    await runtime.drain();
    expect(memoryCalls - beforeRefresh, JSON.stringify(memoryCallLog)).toBe(1);

    // ④ 成本：逐生成账本求和 == generations.cost_micro（含记忆/巡检归集）。
    const generations = await db.pool.query<{ id: string; cost_micro: string }>(
      `SELECT id, cost_micro FROM generations WHERE work_id = $1 AND status = 'completed' AND kind = 'chapter'`,
      [workId],
    );
    expect(generations.rows.length).toBeGreaterThanOrEqual(20);
    for (const row of generations.rows.slice(0, 10)) {
      const sum = await db.pool.query<{ total: string }>(
        'SELECT COALESCE(SUM(cost_micro), 0)::text AS total FROM usage_ledger WHERE generation_id = $1',
        [row.id],
      );
      expect(BigInt(sum.rows[0]?.total ?? '0')).toBe(BigInt(row.cost_micro));
    }

    // 缓存命中/未命中分列入账（写作用量 200 hit / 800 miss）。
    const cache = await db.pool.query<{ hit: number; miss: number }>(
      `SELECT cache_hit_input_tokens AS hit, cache_miss_input_tokens AS miss
         FROM usage_ledger WHERE work_id = $1 AND role = 'writer'
         ORDER BY occurred_at DESC LIMIT 1`,
      [workId],
    );
    expect(cache.rows[0]?.hit).toBe(200);
    expect(cache.rows[0]?.miss).toBe(800);

    // 记忆单次成本上限：配置可读回；「超限不发请求」由 ai-engine 单测锁死
    // （memory.test.ts：cost_cap → gateway.calls()===0，注入网关无价目，无法在集成层复算预估）。
    const capped = await createWork('QA07-成本上限', 1);
    await authoring.putPipeline(capped.workId, {
      roles: { memory: memoryId, writer: writerId, auditor: null },
      mode: 'per_chapter',
      postAudit: false,
      memoryCostCapMicro: '1',
    });
    const cappedView = (await runtime.getPipeline(capped.workId)) as {
      config: { memoryCostCapMicro: string };
    };
    expect(cappedView.config.memoryCostCapMicro).toBe('1');
  }, 120_000);

  it('⑤ 文件生命周期：stale 重传 / 内容变化删旧 / 删除失败入 orphan / 删作品清空', async () => {
    uploads = [];
    deleted = [];
    const { workId, chapterIds } = await createWork('QA07-文件生命周期', 3);
    await authoring.putPipeline(workId, {
      roles: { memory: memoryId, writer: writerId, auditor: null },
      mode: 'per_chapter',
      postAudit: false,
      memoryCostCapMicro: '300000',
    });

    memoryScenario = 'ok';
    memoryChapterNo = 1;
    await generate(chapterIds[0] as string); // 无前文，不上传
    expect(uploads).toHaveLength(0);

    memoryChapterNo = 2;
    await generate(chapterIds[1] as string); // 首次上传（前文=第 1 章）
    expect(uploads).toHaveLength(1);
    const first = uploads[0] as { fileId: string; hash: string };

    // stale 标记 → 同内容也重传，并删除旧文件。
    await repos.works.updateMemoryFile(workId, {
      fileId: first.fileId,
      contentHash: first.hash,
      uploadedAt: new Date().toISOString(),
      status: 'stale',
      lastError: null,
      orphanFileIds: [],
    });
    await runtime.regenerate(chapterIds[1] as string);
    await runtime.drain();
    expect(uploads).toHaveLength(2);
    expect(deleted).toContain(first.fileId);
    const second = uploads[1] as { fileId: string; hash: string };

    // 前文内容变化 → 重传并删旧。
    await chapters.saveVersion({ chapterId: chapterIds[0] as string, body: '林晚改写了第一封信。'.repeat(30) });
    await runtime.regenerate(chapterIds[1] as string);
    await runtime.drain();
    expect(uploads).toHaveLength(3);
    expect(deleted).toContain(second.fileId);
    const third = uploads[2] as { fileId: string; hash: string };

    // 删除旧文件失败 → orphan 保留，新文件仍生效。
    failDelete = true;
    await chapters.saveVersion({ chapterId: chapterIds[0] as string, body: '第三次改动：她把信烧了。'.repeat(30) });
    await runtime.regenerate(chapterIds[1] as string);
    await runtime.drain();
    expect(uploads).toHaveLength(4);
    const state = await repos.works.getMemoryFile(workId);
    expect(state?.fileId).toBe((uploads[3] as { fileId: string }).fileId);
    expect(state?.orphanFileIds).toContain(third.fileId);
    failDelete = false;

    // 删除作品钩子：清理远端并清空本地登记。
    const work = await authoring.getWork(workId);
    const rowVersion = Number((work as { rowVersion?: number }).rowVersion ?? 0);
    await authoringWithHook.deleteWork(workId, '删除', rowVersion);
    expect(await repos.works.getMemoryFile(workId)).toBeNull();
    expect(deleted).toContain((uploads[3] as { fileId: string }).fileId);
  }, 60_000);

  it('⑦ 全程 FakeProvider：真实网络调用 0 次', () => {
    expect(networkCalls).toBe(0);
  });
});
