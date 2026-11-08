/**
 * 仿写方案在正文生成期的生效点（批次 E）。
 *
 * 断言对象是**发给模型的请求体与 generations.context_manifest_json**，不是落库字段：
 * 方案只写进库里而没进请求体，就是"选了但没用"（设计文档 §3.4 点名的正是这条失效）。
 *
 * 三处生效各钉一条：
 * ① `sample` 段：文风锚那本书的档案样本排最前（额度只有 2/3/5 条，顺序即选择权）；
 * ② `reference` 段与原文取样：被标成 `avoid` 的书整本退出，manifest 里不该出现它的 id；
 * ③ L4 动态段：出现"本章文风向《X》靠拢 … 必须避开…"。
 * 另加底线：没启用方案时请求体不含任何融合指令（新书路径逐字不变）。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFakeGateway,
  type ChatRequest,
  type ChunkHandler,
  type FailoverCandidate,
} from '@novel/ai-engine';
import {
  MemoryVault,
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type ArchiveStyleRecord,
  type FusionPlanItem,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../config';
import { createLogger } from '../logger';
import { createAuthoringRuntime } from '../authoring/runtime';
import { createChapterRuntime, type ChapterRuntime } from './runtime';

const logger = createLogger('fusion-effect-it', 'error');
const WRITER_TEXT = '渡口的灯亮着，他把信按在桌上没再说话。'.repeat(40);

const BOOKS = [
  { title: '甲书', marker: '甲书原文样本块', sample: '甲书样本：短句，动作密度高。' },
  { title: '乙书', marker: '乙书原文样本块', sample: '乙书样本：长句铺陈景物。' },
  { title: '丙书', marker: '丙书原文样本块', sample: '丙书样本：脏话连篇的对话。' },
] as const;

function styleWith(samples: readonly string[]): ArchiveStyleRecord {
  return {
    avgSentenceLen: null,
    sentenceCv: null,
    dialogueRatio: null,
    metaphorDensity: null,
    idiomDensity: null,
    pov: null,
    paragraphRhythm: null,
    features: ['节奏'],
    samples,
  };
}

function plan(roles: FusionPlanItem['roles']): FusionPlanItem {
  return {
    ordinal: 1,
    orientation: 'style',
    name: '以甲书声线为锚',
    oneLiner: '借甲书的声线与乙书的骨架，丙书的东西一律避开',
    roles,
    keep: ['第一人称不可靠叙述'],
    avoid: ['丙书的脏话句式', '甲书的船名'],
    transplant: { genre: null, worldRules: [], characterFunctions: [] },
    readerPromise: '前三章给一个非答不可的问题',
    differentiators: [],
    recommendedStrength: 'heavy',
    riskNotes: [],
  };
}

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let chapterRuntime: ChapterRuntime;
let dataDir = '';
let workId = '';
let writerId = '';
let l1Id = '';
const refIds: string[] = [];
const prompts: string[] = [];

function candidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 12 }, () => ({ text: WRITER_TEXT, tokensIn: 900, tokensOut: 500 })),
    { model: 'writer-fusion', provider: 'fake' },
  );
  const recorder = {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      prompts.push(request.messages.map((message) => message.content).join('\n'));
      return gateway.streamChat(request, onChunk);
    },
  } as const;
  return [{ gateway: recorder, modelId: writerId, modelName: 'writer-fusion', mode: 'byok' }];
}

/** 生成一章并把请求体抓回来。 */
async function generate(chapterNo: number, key: string): Promise<{ prompt: string; manifest: Record<string, unknown> }> {
  const chapter = await chapters.createChapter({ workId, chapterNo, title: `融合章 ${String(chapterNo)}` });
  const outline = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: l1Id,
    chapters: [{ chapterNo, title: `融合章 ${String(chapterNo)}`, wordTarget: 4000 }],
  });
  await authoring.confirmOutline(outline.id);
  prompts.length = 0;
  const started = await chapterRuntime.startGeneration(chapter.id, { idempotencyKey: key });
  await chapterRuntime.drain();
  const generation = await chapters.getGeneration(started.generationId);
  expect(generation?.status, `第 ${String(chapterNo)} 章应生成完成`).toBe('completed');
  expect(prompts).toHaveLength(1);
  return {
    prompt: prompts[0] ?? '',
    manifest: (generation?.contextManifest ?? {}) as Record<string, unknown>,
  };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-fusion-effect-'));
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  repos = createRepositories(db.pool as never, { dataDir });
  const vault = new MemoryVault();
  const writer = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'writer-fusion',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '7777',
    capabilities: { stream: true },
    status: 'verified',
    priority: 10,
  });
  writerId = writer.id;
  await vault.set(writerId, 'sk-writer', 'fake');

  await authoring.putAppSettings({ exfiltrationAck: true });
  const work = await authoring.createWork({ title: '仿写-生效' });
  workId = work.work.id;

  // 章正文生成要求 L2 挂在已确认的 L1 下（confirmOutline 会查上级），这里先把链搭好
  const l0 = await authoring.createOutline({ workId, level: 'L0', payload: { theme: '渡口' } });
  await authoring.confirmOutline(l0.id);
  const l1 = await authoring.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1, title: '第一程', chapterFrom: 1, chapterTo: 20 }] },
  });
  await authoring.confirmOutline(l1.id);
  l1Id = l1.id;

  const authoringRuntime = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: true, dataDir },
    logger,
    pool: db.pool as never,
    vault,
  });
  const dir = join(dataDir, 'books');
  await mkdir(dir, { recursive: true });
  for (const book of BOOKS) {
    const path = join(dir, `${book.title}.txt`);
    const body = `${book.marker}：河风掀开半页稿纸，灯芯爆了一声。`.repeat(12);
    const text = [`第一章 ${book.title}`, body, `第二章 ${book.title}的下卷`, body].join('\n') + '\n';
    await writeFile(path, new TextEncoder().encode(text));
    const created = (await authoringRuntime.createRef({
      workId,
      filePath: path,
      fileName: `${book.title}.txt`,
      sizeBytes: Buffer.byteLength(text),
      title: book.title,
    })) as { refId: string };
    await authoringRuntime.startRefParse(workId, created.refId);
    await authoringRuntime.drain();
    refIds.push(created.refId);
    await authoring.createArchive(workId, {
      refId: created.refId,
      sourceKind: 'reference',
      plotSummary: `${book.title}的梗概`,
      characters: [],
      relations: [],
      world: [],
      style: styleWith([book.sample, `${book.sample}（第二落）`]),
    });
  }
  await authoringRuntime.drain();

  chapterRuntime = createChapterRuntime({
    config: { ...loadConfig(), fakeModel: true, dataDir },
    logger,
    pool: db.pool as never,
    vault,
    candidateFactory: candidates,
  });
});

afterAll(async () => {
  await chapterRuntime?.drain();
  await db?.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('① 没启用方案时不留任何融合痕迹', () => {
  it('请求体里没有融合指令，样本按导入顺序', async () => {
    const { prompt } = await generate(1, 'fusion-off');
    expect(prompt).not.toContain('本章文风向');
    expect(prompt).toContain('甲书样本');
  });
});

describe('② 启用方案后的三处生效', () => {
  it('文风锚样本排最前、avoid 那本退出参考段与取样、L4 追加方案指令', async () => {
    const batch = await authoring.createFusionPlan({
      workId,
      prompt: '借甲书声线',
      source: { effectiveRefIds: refIds },
    });
    await authoring.updateFusionPlan(batch.id, {
      plans: [
        plan([
          { refId: refIds[2] ?? '', refTitle: '丙书', role: 'avoid', weight: 10 },
          { refId: refIds[1] ?? '', refTitle: '乙书', role: 'structure', weight: 70 },
          { refId: refIds[0] ?? '', refTitle: '甲书', role: 'style', weight: 95 },
        ]),
      ],
    });
    const adopted = await authoring.adoptFusionPlan(batch.id, 1, { imitationStrength: 'heavy' });
    expect(adopted.settings.imitationStrength).toBe('heavy');

    const { prompt, manifest } = await generate(2, 'fusion-on');
    // ③ L4 动态段
    expect(prompt).toContain('本章文风向《甲书》靠拢');
    expect(prompt).toContain('本章结构与规则取自：《乙书》');
    expect(prompt).toContain('必须避开原书的这些东西：丙书的脏话句式；甲书的船名');
    // ① 样本顺序：heavy 档 5 条额度，甲书的两条档案样本必须排在乙书之前
    expect(prompt.indexOf('甲书样本')).toBeLessThan(prompt.indexOf('乙书样本'));
    // ② avoid 那本整本退出：既不进原文取样，也不进参考段
    expect(prompt).not.toContain('丙书原文样本块');
    expect(prompt).not.toContain('丙书样本');
    // manifest 的 segments 只带 chunk id，书 id 不落这里；
    // 「哪本书进了请求体」的判据就是上面的请求体本身，不再假装 manifest 能证明它。
    expect(Object.keys(manifest)).toContain('segments');
  });
});

describe('③ 换方案立刻换文风锚', () => {
  it('style 换成乙书后，乙书样本排到甲书之前', async () => {
    const previous = await authoring.getAdoptedFusionPlan(workId);
    const batch = await authoring.createFusionPlan({ workId, prompt: '换成乙书声线', source: {} });
    await authoring.updateFusionPlan(batch.id, {
      plans: [
        plan([
          { refId: refIds[0] ?? '', refTitle: '甲书', role: 'structure', weight: 60 },
          { refId: refIds[1] ?? '', refTitle: '乙书', role: 'style', weight: 95 },
          { refId: refIds[2] ?? '', refTitle: '丙书', role: 'tone', weight: 30 },
        ]),
      ],
    });
    const adopted = await authoring.adoptFusionPlan(batch.id, 1, {});
    expect(adopted.previousPlanId).toBe(previous?.id ?? null);

    const { prompt } = await generate(3, 'fusion-switch');
    expect(prompt).toContain('本章文风向《乙书》靠拢');
    expect(prompt.indexOf('乙书样本')).toBeLessThan(prompt.indexOf('甲书样本'));
  });
});
