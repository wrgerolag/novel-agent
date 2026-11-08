/**
 * 「选书即可参考」的端到端回归锁（作家视角 v2 · A+B）。
 *
 * 只有真库才能证明的两件事：
 * ① **不抽档案也有 L3 样本**：作者挂上书、跳过档案抽取，仿真强度决定的样本段仍然是满的，
 *    内容真的来自参考书原文（A 层）；
 * ② **按需检索真的执行了**：注入一个只会说「去翻某处」的规划网关，那处原文必须出现在
 *    发给模型的请求体里，且参考书段的来源标签要写明「按需检索 N 处」——不是只活在日志里（B 层）。
 *
 * 另外钉住「关掉开关就一次都不调规划」：这是成本开关，不是装饰。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  createHashEmbeddingProvider,
  embedRefChunks,
  importReferenceBook,
  asSqlDb,
  type ChatRequest,
  type ChunkHandler,
  type FailoverCandidate,
} from '@novel/ai-engine';
import {
  MemoryVault,
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type AuthoringStore,
  type ChapterStore,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { recallReferencesWithPlan } from './ref-planning';
import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('ref-on-demand-it', 'error');
const WRITER_TEXT = '塔铃响了半宿，他没有回头。'.repeat(30);
/** 只出现在甲书第二章的短语：规划意图点名它，才可能被检索到。 */
const MARKER = '归雁塔下埋着一封旧信';
const FILLER = '风从门缝里挤进来，灯芯被吹得一明一暗，他坐着没有动，听见远处有人在敲更。';

function sentence(seed: string): string {
  return `${seed}${FILLER}`;
}

/**
 * 每章 ~900 字（默认切块 500/80 → 每章 2 块），保证块长过得了
 * `STYLE_SAMPLE_MIN_CHARS`：真实章节都是几千字，样本不该被短章饿死。
 */
function chapter(title: string, opening: string): string {
  const lines = [
    sentence(opening),
    sentence('他把手按在门框上。'),
    sentence('檐下的水一滴一滴落在青石上。'),
    sentence('远处有人在敲更，声音很轻。'),
    sentence('她低头把袖口理好，什么也没说。'),
    sentence('灯芯爆了一下，影子在墙上晃。'),
    sentence('门外传来脚步，又在窗下停住。'),
    sentence('他终于抬手，把门推开一条缝。'),
  ];
  return `${title}\n${lines.join('')}\n`;
}

function bookText(): string {
  return [
    '《归塔》',
    '',
    chapter('第一章 雨夜', '沈砚在青石桥下等人，雨把檐角敲得很响。'),
    chapter('第二章 古塔', `沈砚推开门，${MARKER}，塔铃在风里响了整夜。`),
    chapter('第三章 归途', '他终于走进塔门，门轴的响声在夜里传得很远。'),
  ].join('\n');
}

let db: TestDb;
let repos: RepositorySet;
let authoring: AuthoringStore;
let chapters: ChapterStore;
let dataDir = '';
let workId = '';
let refId = '';
let writerId = '';
const prompts: string[] = [];
/** 规划网关每次收到的请求（含 messages），用于断言目录真的给了模型。 */
const planRequests: string[] = [];
const embedding = createHashEmbeddingProvider();

function candidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 8 }, () => ({ text: WRITER_TEXT, tokensIn: 900, tokensOut: 400 })),
    { model: 'writer-fast', provider: 'fake' },
  );
  const recorder = {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      prompts.push(request.messages.map((message) => message.content).join('\n'));
      return gateway.streamChat(request, onChunk);
    },
  } as const;
  return [{ gateway: recorder, modelId: writerId, modelName: 'writer-fast', mode: 'byok' }];
}

/** 只会说「去翻第二章那封信」的规划网关。 */
function plannerGateway(turns = 8) {
  const gateway = createFakeGateway(
    Array.from({ length: turns }, () => ({
      text: JSON.stringify({ queries: [{ book: '归塔', keywords: [MARKER], reason: '同类场面' }] }),
      tokensIn: 300,
      tokensOut: 40,
    })),
    { model: 'planner-fake', provider: 'fake' },
  );
  return {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      planRequests.push(request.messages.map((message) => message.content).join('\n'));
      return gateway.streamChat(request, onChunk);
    },
  } as const;
}

async function makeWork(title: string): Promise<string> {
  const created = await authoring.createWork({ title });
  const id = created.work.id;
  const l0 = await authoring.createOutline({
    workId: id,
    level: 'L0',
    payload: {
      genre: '悬疑',
      theme: '追查',
      centralConflict: '塔下旧信',
      ending: '真相保留',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '3 万字',
    },
  });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId: id,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1 }] },
  });
  await authoring.confirmOutline(l1.id);
  const l2 = await authoring.createOutline({
    workId: id,
    level: 'L2',
    parentId: l1.id,
    chapters: [1, 2, 3, 4].map((chapterNo) => ({
      chapterNo,
      title: `第 ${String(chapterNo)} 章 古塔`,
      events: ['沈砚入塔'],
      characters: ['沈砚'],
      hook: '塔门开启',
    })),
  });
  await authoring.confirmOutline(l2.id);
  return id;
}

type SegmentRow = {
  kind: string;
  count: number;
  sourceId: string | null;
  sourceLabel?: string | null;
};

async function runGenerate(runtime: ChapterRuntime, chapterNo: number) {
  const chapter = await chapters.createChapter({
    workId,
    chapterNo,
    title: `第 ${String(chapterNo)} 章 古塔`,
  });
  prompts.length = 0;
  planRequests.length = 0;
  const started = await runtime.startGeneration(chapter.id, {
    idempotencyKey: `gen-${String(chapterNo)}`,
  });
  await runtime.drain();
  const generation = await chapters.getGeneration(started.generationId);
  expect(generation?.status, '生成必须完成（规划任何失败都只降级）').toBe('completed');
  expect(prompts).toHaveLength(1);
  return {
    prompt: prompts[0] as string,
    segments: ((generation?.contextManifest ?? {}) as { segments?: SegmentRow[] }).segments ?? [],
  };
}

let runtime: ChapterRuntime;
let plannerCalls = 0;

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-ref-on-demand-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();
  await authoring.putAppSettings({ exfiltrationAck: true });

  const writer = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'writer-fast',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '7777',
    capabilities: { stream: true },
    status: 'verified',
    priority: 10,
  });
  writerId = writer.id;
  await vault.set(writerId, 'sk-writer', 'fake');

  workId = await makeWork('按需参考作品');
  const dir = join(dataDir, 'books');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'a.txt');
  await writeFile(path, new TextEncoder().encode(bookText()));
  const imported = await importReferenceBook(repos, { workId, filePath: path, title: '归塔' });
  if (!imported.ok) throw new Error(`导入失败：${imported.code} ${imported.message}`);
  refId = imported.refId;
  await embedRefChunks(asSqlDb(db.pool as never), {
    refId,
    provider: embedding,
    batchSize: 4,
    concurrency: 2,
  });

  const config = { ...loadConfig(), fakeModel: false, dataDir };
  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    vault,
    candidateFactory: candidates,
    embedding,
    plannerGatewayFactory: () => {
      plannerCalls += 1;
      return plannerGateway() as never;
    },
  });
});

afterAll(async () => {
  await runtime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('A · 不抽档案也有 L3 样本', () => {
  it('取样查询本身能拿到原文块（只取正文章、按位置均匀）', async () => {
    const chunks = await authoring.listRefStyleChunks([refId], { perRef: 3 });
    expect(chunks.length, '三章正文应至少取到 3 块').toBeGreaterThanOrEqual(3);
    expect(chunks.every((chunk) => chunk.refId === refId)).toBe(true);
    expect(chunks[0]?.body).toContain('雨');
  });

  it('中等仿写档：样本段直接取自参考书原文，来源写明「原文取样」', async () => {
    // 前置事实：这本书一份档案都没有
    expect(await authoring.listLatestArchives(workId)).toHaveLength(0);

    const { prompt, segments } = await runGenerate(runtime, 1);
    const sample = segments.find((segment) => segment.kind === 'sample');
    expect(sample?.count, '中档应取 3 段样本').toBe(3);
    expect(sample?.sourceLabel).toBe('参考书原文取样');
    expect(prompt).toContain('【L3 样本】');
    // 样本正文来自书里（不是模型编的、也不是空段）
    expect(prompt).toContain(FILLER.slice(0, 20));
  });

  it('规划默认关（中档 = auto 不触发），规划网关一次都没被调', async () => {
    await runGenerate(runtime, 2);
    expect(plannerCalls, '中档不该为规划多花一次调用').toBe(0);
  });
});

describe('B · 重档才做检索规划', () => {
  it('规划意图被真的执行：那处原文进了请求体，来源标签写明「按需检索」', async () => {
    await authoring.updateWorkSettings(workId, { imitationStrength: 'heavy' });
    plannerCalls = 0;
    const { prompt, segments } = await runGenerate(runtime, 3);
    expect(plannerCalls, '重档默认开启规划').toBe(1);
    // 目录真的交给了模型：书名与章标题都在
    expect(planRequests[0]).toContain('《归塔》');
    expect(planRequests[0]).toContain('第二章 古塔');

    const reference = segments.find((segment) => segment.kind === 'reference');
    expect(reference?.count, '参考书段仍要有内容').toBeGreaterThan(0);
    expect(reference?.sourceLabel, '来源标签应写出按需检索').toContain('按需检索');
    expect(reference?.sourceLabel).toContain('《归塔》');
    expect(prompt, '规划点名的原文必须出现在请求体里').toContain(MARKER);
  });

  it('关掉开关（off）就完全不调规划', async () => {
    await authoring.putPipeline(workId, {
      roles: { memory: null, writer: null, auditor: null },
      mode: 'checkpoint',
      checkpointEvery: 5,
      auditEvery: 10,
      postAudit: true,
      memoryCostCapMicro: '300000',
      referencePlanning: 'off',
    });
    plannerCalls = 0;
    await runGenerate(runtime, 4);
    expect(plannerCalls).toBe(0);
  });
});

describe('装配入口的三条降级路径', () => {
  it('enabled=false 时连网关都不取，planStatus=off', async () => {
    let asked = 0;
    const outcome = await recallReferencesWithPlan(
      {
        pool: db.pool as never,
        embedding,
        plannerGateway: () => {
          asked += 1;
          return Promise.resolve(null);
        },
      },
      {
        refIds: [refId],
        workId,
        outline: '沈砚入塔',
        catalog: [],
        enabled: false,
      },
    );
    expect(asked).toBe(0);
    expect(outcome.planStatus).toBe('off');
    expect(outcome.plan).toEqual([]);
  });

  it('没有可用规划模型时降级为 skipped，基线召回照旧', async () => {
    const outcome = await recallReferencesWithPlan(
      { pool: db.pool as never, embedding, plannerGateway: () => Promise.resolve(null) },
      {
        refIds: [refId],
        workId,
        outline: '沈砚入塔',
        catalog: [{ refId, title: '归塔', chapterTitles: ['第一章 雨夜'] }],
        enabled: true,
      },
    );
    expect(outcome.planStatus).toBe('skipped');
    expect(outcome.planNote).toContain('未配置');
    expect(outcome.passages.length).toBeGreaterThan(0);
  });

  it('规划完成时 plan 里带出「查了什么、命中几条」，refIds 覆盖到实际用到的书', async () => {
    const outcome = await recallReferencesWithPlan(
      {
        pool: db.pool as never,
        embedding,
        plannerGateway: () => Promise.resolve(plannerGateway(2) as never),
      },
      {
        refIds: [refId],
        workId,
        outline: '沈砚入塔',
        catalog: [{ refId, title: '归塔', chapterTitles: ['第一章 雨夜', '第二章 古塔'] }],
        enabled: true,
      },
    );
    expect(outcome.planStatus).toBe('completed');
    expect(outcome.plan).toHaveLength(1);
    expect(outcome.plan[0]?.book).toBe('归塔');
    expect(outcome.plan[0]?.hits).toBeGreaterThan(0);
    expect(outcome.refIds).toContain(refId);
    // 合并后的 priority 必须严格递减（组装器据此裁剪）
    const priorities = outcome.passages.map((passage) => passage.priority);
    expect([...priorities].sort((a, b) => b - a)).toEqual(priorities);
  });
});
