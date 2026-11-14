/**
 * 多模型流水线真库集成测试（S2-AI-06 / FR-22；PG 5433 + FakeProvider，0 真实网络）。
 *
 * 验收：
 * - 记忆官产出约束包 → 落 `chapter_meta` + `generations.constraint_bundle_hash`，并作为**独立约束包段**进入主笔请求与 manifest；
 * - 记忆官失败 → 主笔照常写完（`warning{E_MEMORY_DEGRADED}`），章节状态不受影响；
 * - 频率：checkpoint 模式未到间隔不调记忆官（复用上次约束包）；
 * - 记忆文件登记写回 `works.memory_file_json`，旧文件进 orphanFileIds；
 * - 巡检官产出写入 `consistency_issues`（detector=`fullbook_llm`）+ `events(fullbook_audit)`；
 * - 用量按角色记账（`usage_ledger.role` = memory / auditor）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  type ChatGateway,
  type ChatRequest,
  type ChunkHandler,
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

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('pipeline-it', 'error');
const WRITER_TEXT = '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。'.repeat(60);

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';

let workId = '';
let chapter1 = '';
let chapter2 = '';
let chapter3 = '';
let memoryId = '';
let writerId = '';
let auditorId = '';

let memoryModeOk = true;
let bundleChapterNo = 1;
let memoryCalls = 0;
let auditCalls = 0;
let auditPrompts: string[] = [];
let uploaded: string[] = [];
let writerPrompts: string[] = [];
let deleted: string[] = [];

function bundleJson(): string {
  return JSON.stringify({
    schemaVersion: 1,
    chapterNo: bundleChapterNo,
    mustKeep: [
      {
        kind: 'character',
        subject: '林晚',
        fact: '档案馆管理员，不轻易相信他人',
        evidence: { chapterNo: 1, quote: '林晚把最后一封信收进抽屉' },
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
    timeline: [
      { chapterNo: 1, event: '雨夜整理旧档案', evidence: { chapterNo: 1, quote: '雨落在瓦上' } },
    ],
    openForeshadows: [
      {
        label: '匿名信',
        setChapterNo: 1,
        plannedPayoffChapterNo: null,
        evidence: { chapterNo: 1, quote: '最后一封信' },
      },
    ],
    recentEvents: [
      { chapterNo: 1, summary: '林晚收信', evidence: { chapterNo: 1, quote: '收进抽屉' } },
    ],
    voice: { pov: '第三人称', tone: '克制', samples: ['雨落在瓦上。'] },
    confidence: 0.82,
    warnings: [],
  });
}

function auditJson(): string {
  return JSON.stringify({
    issues: [
      {
        dimension: 'timeline',
        severity: 'warn',
        chapterNo: 2,
        quote: '第二天清晨',
        evidence: { left: '第 1 章：雨夜', right: '第 2 章：第二天清晨却仍是雨季' },
      },
    ],
    summary: '时间线存在一处冲突',
  });
}

function memoryGateway(): ChatGateway {
  const fake = createFakeGateway(
    Array.from({ length: 4 }, () => ({
      text: memoryModeOk ? bundleJson() : '这不是合法约束包，记忆官抽风了',
    })),
    { model: 'memory-long', provider: 'fake' },
  );
  return {
    ...fake,
    streamChat: async (request, onChunk) => {
      memoryCalls += 1;
      return fake.streamChat(request, onChunk);
    },
  };
}

function auditorGateway(): ChatGateway {
  const fake = createFakeGateway(Array.from({ length: 4 }, () => ({ text: auditJson() })), {
    model: 'auditor-pro',
    provider: 'fake',
  });
  return {
    ...fake,
    streamChat: async (request, onChunk) => {
      auditCalls += 1;
      // 巡检到底看了哪些正文，只能从 ChatRequest 取证：落库的章号范围证明不了送出的文本
      auditPrompts.push(request.messages.map((message) => message.content).join('\n'));
      return fake.streamChat(request, onChunk);
    },
  };
}

function writerCandidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(Array.from({ length: 8 }, () => ({ text: WRITER_TEXT })), {
    model: 'writer-fast',
    provider: 'fake',
  });
  // 记录发给主笔的正文：约束包是否真进请求，只能看 ChatRequest（落库字段不算证据）。
  const recorder = {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      writerPrompts.push(request.messages.map((message) => message.content).join('\n'));
      return gateway.streamChat(request, onChunk);
    },
  } as const;
  return [{ gateway: recorder, modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

function framesOf(generationId: string): { event: string; data: Record<string, unknown> }[] {
  return runtime.hub.frames(generationId).map((frame) => ({
    event: frame.event,
    data: JSON.parse(frame.data) as Record<string, unknown>,
  }));
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-pipeline-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

  const memory = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'memory-long',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '3333',
    capabilities: { file_reference: true, json_schema: true },
    status: 'verified',
    priority: 8,
  });
  memoryId = memory.id;
  const writer = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'writer-fast',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '4444',
    capabilities: { stream: true },
    status: 'verified',
    priority: 10,
  });
  writerId = writer.id;
  const auditor = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'auditor-pro',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '5555',
    capabilities: { json_schema: true },
    status: 'verified',
    priority: 6,
  });
  auditorId = auditor.id;
  await vault.set(memoryId, 'sk-memory', 'fake');
  await vault.set(writerId, 'sk-writer', 'fake');
  await vault.set(auditorId, 'sk-auditor', 'fake');

  const work = await authoring.createWork({ title: '流水线作品' });
  workId = work.work.id;
  await authoring.putAppSettings({ exfiltrationAck: true });
  const l0 = await authoring.createOutline({
    workId,
    level: 'L0',
    payload: {
      genre: '悬疑',
      theme: '记忆',
      centralConflict: '追查记忆',
      ending: '保留真实',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '80 万字',
      mainCharacters: ['林晚'],
      worldHook: '记忆可存档',
      sellingPoint: '档案馆悬疑',
    },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1 }] },
  });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1.id,
    chapters: [
      { chapterNo: 1, title: '雨停之后', wordTarget: 1000 },
      { chapterNo: 2, title: '匿名档案', wordTarget: 1000 },
      { chapterNo: 3, title: '第二封信', wordTarget: 1000 },
    ],
  });
  await authoring.confirmOutline(l2.id);
  chapter1 = (await chapters.createChapter({ workId, chapterNo: 1 })).id;
  chapter2 = (await chapters.createChapter({ workId, chapterNo: 2 })).id;
  chapter3 = (await chapters.createChapter({ workId, chapterNo: 3 })).id;

  // 逐章记忆 + 采纳后巡检（auditEvery=2）
  await authoring.putPipeline(workId, {
    roles: { memory: memoryId, writer: writerId, auditor: auditorId },
    mode: 'per_chapter',
    checkpointEvery: 5,
    auditEvery: 2,
    postAudit: true,
    memoryCostCapMicro: '300000',
  });

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    candidateFactory: writerCandidates,
    memoryGatewayFactory: memoryGateway,
    auditorGatewayFactory: auditorGateway,
    fileAdapter: {
      uploadFile: async (input) => {
        uploaded.push(input.contentHash);
        return { fileId: `file-${String(uploaded.length)}` };
      },
      deleteFile: async (fileId) => {
        deleted.push(fileId);
      },
    },
  });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-AI-06 多模型流水线', () => {
  it('配置读写：三角色就绪、无能力缺失告警', async () => {
    const view = (await runtime.getPipeline(workId)) as {
      config: { roles: Record<string, string | null>; mode: string };
      roles: Record<string, { modelName: string | null; ready: boolean; missingCapabilities: string[] }>;
      warnings: string[];
    };
    expect(view.config.mode).toBe('per_chapter');
    expect(view.config.roles).toEqual({ memory: memoryId, writer: writerId, auditor: auditorId });
    expect(view.roles.memory?.modelName).toBe('memory-long');
    expect(view.roles.writer?.ready).toBe(true);
    expect(view.roles.memory?.missingCapabilities).toEqual([]);
    expect(view.warnings).toEqual([]);
  });

  it('记忆官产出约束包：落 chapter_meta + generations，并作为独立段进主笔请求', async () => {
    bundleChapterNo = 1;
    const started = await runtime.startGeneration(chapter1, { idempotencyKey: 'pipeline-1' });
    await runtime.drain();

    expect(memoryCalls).toBe(1);
    expect(uploaded).toHaveLength(0); // 第 1 章无前文，不上传文件（摘要仍参与）
    const bundle = await chapters.getConstraintBundle(chapter1);
    expect(bundle).not.toBeNull();
    expect(bundle?.hash).toMatch(/^[0-9a-f]{64}$/u);
    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.constraintBundleHash).toBe(bundle?.hash);

    // 约束包必须是**独立上下文段**进请求：此前它被拼进 L4 字符串，绕过 80% 预算与溢出判定，
    // 且 manifest 里没有这一段（违反 §9.5「manifest 即发送清单」的同源要求）。
    expect(writerPrompts).toHaveLength(1);
    const prompt = writerPrompts[0] as string;
    expect(prompt).toContain('【约束包】');
    expect(prompt).toContain('本章不得揭晓写信人');
    expect(prompt).toContain('林晚｜档案馆管理员，不轻易相信他人');
    expect(prompt, '不再以 L4 拼接形式注入').not.toContain('交接约束包（记忆官产出');

    const manifest = (generation?.contextManifest ?? {}) as {
      segments: { kind: string; count: number; priority: number; trimmed: boolean; sourceId: string | null }[];
    };
    const constraint = manifest.segments.find((segment) => segment.kind === 'constraint');
    expect(constraint?.count, '约束包按分节进条目').toBeGreaterThanOrEqual(5);
    expect(constraint?.priority).toBe(3);
    // constraint 是必需段：进预算但不参与裁剪。
    expect(constraint?.trimmed).toBe(false);
    expect(constraint?.sourceId).toBe(bundle?.hash);
    const bible = manifest.segments.find((segment) => segment.kind === 'bible');
    expect((constraint?.priority ?? 0)).toBeGreaterThan(bible?.priority ?? 0);

    const frames = framesOf(started.generationId);
    const meta = frames.find((frame) => frame.event === 'meta')?.data as
      | { pipeline: { memoryModel: string | null; memoryMode: string; constraintBundleHash: string | null } }
      | undefined;
    expect(meta?.pipeline.memoryModel).toBe('memory-long');
    expect(meta?.pipeline.memoryMode).toBe('per_chapter');
    expect(meta?.pipeline.constraintBundleHash).toBe(bundle?.hash);
    const memoryPhase = frames.filter(
      (frame) => frame.event === 'phase' && (frame.data as { role?: string }).role === 'memory',
    );
    expect(memoryPhase.length).toBeGreaterThanOrEqual(1);

    // 记忆官用量按 role=memory 记账
    const byRole = await repos.usage.aggregateByRole(workId);
    expect(byRole.find((item) => item.role === 'memory')?.calls).toBe(1);
  });

  it('巡检官写入 consistency_issues（detector=fullbook_llm）+ events(fullbook_audit)', async () => {
    const issues = await chapters.listConsistencyIssues({ workId, detector: 'fullbook_llm' });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      dimension: 'timeline',
      severity: 'warn',
      detector: 'fullbook_llm',
      status: 'open',
    });
    const events = await repos.events.listByName('fullbook_audit', { workId });
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]?.props).toMatchObject({ chapterNo: 1, issueCount: 1, trigger: 'auto' });
    const byRole = await repos.usage.aggregateByRole(workId);
    expect(byRole.find((item) => item.role === 'auditor')?.calls).toBeGreaterThanOrEqual(1);
  });

  it('记忆官失败 → 主笔照常完成，只发 warning（章节不 failed）', async () => {
    memoryModeOk = false;
    bundleChapterNo = 2;
    const before = memoryCalls;
    const started = await runtime.startGeneration(chapter2, { idempotencyKey: 'pipeline-2' });
    await runtime.drain();
    expect(memoryCalls).toBe(before + 2); // 首次失败 + 修复一次

    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.status).toBe('completed');
    const task = await repos.tasks.getById(started.taskId);
    expect(task?.status).toBe('completed');

    const frames = framesOf(started.generationId);
    const warning = frames.find(
      (frame) => frame.event === 'warning' && (frame.data as { code?: string }).code === 'E_MEMORY_DEGRADED',
    );
    expect(warning).toBeDefined();
    expect((warning?.data as { reason?: string }).reason).toBe('json_invalid');
    const done = frames.find((frame) => frame.event === 'done')?.data;
    expect(done).toMatchObject({ status: 'completed' });
    expect(await chapters.getConstraintBundle(chapter2)).toBeNull();
    memoryModeOk = true;
  });

  it('频率：checkpoint 模式未到间隔不调记忆官', async () => {
    await authoring.putPipeline(workId, {
      roles: { memory: memoryId, writer: writerId, auditor: auditorId },
      mode: 'checkpoint',
      checkpointEvery: 5,
      auditEvery: 2,
      postAudit: false,
      memoryCostCapMicro: '300000',
    });
    const before = memoryCalls;
    bundleChapterNo = 3;
    const started = await runtime.startGeneration(chapter3, { idempotencyKey: 'pipeline-3' });
    await runtime.drain();
    // 上次成功产出约束包在第 1 章，间隔 5 → 第 3 章跳过
    expect(memoryCalls).toBe(before);
    const frames = framesOf(started.generationId);
    const memoryPhase = frames.filter(
      (frame) =>
        frame.event === 'phase' &&
        (frame.data as { role?: string }).role === 'memory' &&
        (frame.data as { status?: string }).status === 'skipped',
    );
    expect(memoryPhase.length).toBe(1);
    expect(await chapters.getConstraintBundle(chapter3)).toBeNull();
  });

  it('手动巡检：force=true 忽略频率并追加问题', async () => {
    const before = (await chapters.listConsistencyIssues({ workId, detector: 'fullbook_llm' })).length;
    const outcome = (await runtime.runAudit(workId, { chapterNo: 3, force: true })) as {
      ran: boolean;
      issueCount: number;
      toChapter: number;
    };
    expect(outcome.ran).toBe(true);
    expect(outcome.issueCount).toBe(1);
    expect(outcome.toChapter).toBe(3);
    const after = await chapters.listConsistencyIssues({ workId, detector: 'fullbook_llm' });
    expect(after.length).toBe(before + 1);
    expect(auditCalls).toBeGreaterThanOrEqual(2);
  });

  it('长书巡检：窗口按区间取文，不退化成「把开头当当前稿」', async () => {
    // 30 章 × 约 6.2K 字 ≈ 18.5 万字，超过巡检的 12 万字符上限。
    // 旧实现是「先拼全书（从第 1 章往后截断）再切 [28,30]」→ 切空 → 兜底把开头 4 万字
    // 当成当前稿送出去，于是第 20 章以后的每次巡检都在检第 1 章的内容，账面还更便宜。
    const long = await authoring.createWork({ title: '窗口回归作品' });
    const longId = long.work.id;
    await authoring.putPipeline(longId, {
      roles: { memory: null, writer: null, auditor: auditorId },
      mode: 'per_chapter',
      checkpointEvery: 5,
      auditEvery: 3,
      postAudit: false,
      memoryCostCapMicro: '300000',
    });
    const pad = '雾从河面漫上石阶，林晚把信折好塞进袖口，塔影一直没有动。'.repeat(220);
    for (let no = 1; no <= 30; no += 1) {
      const created = await chapters.createChapter({ workId: longId, chapterNo: no });
      const mark =
        no === 1 ? '【开头记号·不该出现在窗口】' : no === 29 ? '【窗口内记号·必须出现】' : '';
      await chapters.saveVersion({ chapterId: created.id, body: `${mark}${pad}`, origin: 'import' });
    }

    const promptsBefore = auditPrompts.length;
    const outcome = (await runtime.runAudit(longId, {
      chapterNo: 30,
      force: true,
      fromChapter: 28,
      toChapter: 30,
    })) as { ran: boolean; fromChapter: number; toChapter: number };

    expect(outcome.ran).toBe(true);
    expect(outcome.fromChapter).toBe(28);
    expect(auditPrompts).toHaveLength(promptsBefore + 1);
    const prompt = auditPrompts.at(-1) ?? '';
    expect(prompt).toContain('【窗口内记号·必须出现】');
    expect(prompt).not.toContain('【开头记号·不该出现在窗口】');
  });

  it('记忆文件登记：前文变化即上传；频率跳过的章不重传', async () => {
    // 第 1 章无前文 → 未上传；第 2 章有前文 → 上传一次；第 3 章频率跳过 → 不重传
    expect(uploaded).toHaveLength(1);
    expect(deleted).toEqual([]);
    const state = await repos.works.getMemoryFile(workId);
    expect(state?.status).toBe('active');
    expect(state?.fileId).toBe('file-1');
    expect(state?.orphanFileIds).toEqual([]);

    await repos.works.updateMemoryFile(workId, null);
    expect(await repos.works.getMemoryFile(workId)).toBeNull();
  });
});
