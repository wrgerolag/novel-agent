/**
 * FR-05 仿写强度的三腿落地（v1.7 登记的缺口）：轻 1–2 / 中 2–3 / 重 3–5 段样本 + 结构参考指令。
 *
 * 断言对象是发给模型的 ChatRequest 正文与 contextManifest，不是落库字段——
 * 「组装了但没发送」这一类缺陷（S3-UI-01 已踩过）只有看请求体才拦得住。
 */
import { mkdtemp, rm } from 'node:fs/promises';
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
  type PgPool,
  type RepositorySet,
} from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('imitation-strength-it', 'error');
const WRITER_TEXT = '灯芯爆了一声，她把信折回原处。'.repeat(270);

/** 档案里放 6 段样本：轻(2)/中(3)/重(5) 都能观察截断，且第 6 段永不该出现。 */
const SAMPLES = Array.from({ length: 6 }, (_, index) => `样本${String(index + 1)}：河风掀开半页稿纸。`);

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let writerId = '';
let archiveId = '';
const prompts: string[] = [];

function candidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 8 }, () => ({ text: WRITER_TEXT, tokensIn: 900, tokensOut: 500 })),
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

async function generateChapterWithStrength(strength: 'light' | 'medium' | 'heavy', chapterNo: number) {
  await authoring.updateWorkSettings(workId, { imitationStrength: strength });
  const chapter = await chapters.createChapter({ workId, chapterNo, title: `强度章 ${String(chapterNo)}` });
  const outline = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: null,
    chapters: [{ chapterNo, title: `强度章 ${String(chapterNo)}` }],
  });
  await authoring.confirmOutline(outline.id);
  prompts.length = 0;
  const started = await runtime.startGeneration(chapter.id, { idempotencyKey: `strength-${strength}` });
  await runtime.drain();
  const generation = await chapters.getGeneration(started.generationId);
  expect(generation?.status, `${strength} 档应完成生成`).toBe('completed');
  expect(prompts, `${strength} 档应有一次请求`).toHaveLength(1);
  return { prompt: prompts[0] as string, generation };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-imitation-strength-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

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

  const work = await authoring.createWork({ title: '仿写强度作品' });
  workId = work.work.id;
  await authoring.putAppSettings({ exfiltrationAck: true });

  const l0 = await authoring.createOutline({
    workId,
    level: 'L0',
    payload: {
      genre: '悬疑',
      theme: '记忆',
      centralConflict: '追查一封信',
      ending: '保留真实',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '5 万字',
      mainCharacters: ['她'],
      worldHook: '旧档案馆',
      sellingPoint: '信与灯影',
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

  // 参考书档案的文风抽取产物：L3 样本的唯一来源（S1-AI-04 约定只出特征与样本，不复述情节）。
  archiveId = (await authoring.createArchive(workId, {
    sourceKind: 'reference',
    plotSummary: '旧档案馆里一封信的追查过程。',
    style: {
      avgSentenceLen: 18,
      sentenceCv: 0.4,
      dialogueRatio: 0.3,
      metaphorDensity: null,
      idiomDensity: null,
      pov: '第三人称限知',
      paragraphRhythm: '短段推进',
      features: ['短句', '少成语'],
      samples: SAMPLES,
    },
  })).id;
  expect(archiveId, '档案应写入样本来源 id').not.toBe('');

  runtime = createChapterRuntime({
    config: { ...loadConfig(), fakeModel: false, dataDir },
    logger,
    pool: db.pool as never,
    candidateFactory: candidates,
  });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('FR-05 仿写强度决定 L3 样本段数与结构参考', () => {
  it.each([
    ['light', 2],
    ['medium', 3],
    ['heavy', 5],
  ] as const)('%s 档注入 %i 段样本，且段数写进 manifest', async (strength, expected) => {
    const { prompt, generation } = await generateChapterWithStrength(
      strength,
      strength === 'light' ? 2 : strength === 'medium' ? 3 : 4,
    );

    const manifest = (generation?.contextManifest ?? {}) as {
      segments: { kind: string; count: number; originalCount: number; trimmed: boolean; sourceId: string | null }[];
    };
    const sample = manifest.segments.find((segment) => segment.kind === 'sample');
    expect(sample?.count, `${strength} 档 manifest 样本段数`).toBe(expected);
    // 段来源可回溯到具体档案（FR-15：样本不是「来路不明的风格输入」）。
    expect(sample?.sourceId, `${strength} 档样本段应指向参考书档案`).toBe(archiveId);
    // 6 段候选里只取前 expected 段：段数差异必须在请求体里可观察，不能只活在 manifest。
    expect(prompt).toContain('【L3 样本】');
    for (let index = 1; index <= expected; index += 1) {
      expect(prompt, `${strength} 档应含样本 ${String(index)}`).toContain(SAMPLES[index - 1] as string);
    }
    for (let index = expected + 1; index < SAMPLES.length; index += 1) {
      expect(prompt, `${strength} 档不应含样本 ${String(index + 1)}`).not.toContain(SAMPLES[index] as string);
    }
  });

  it('结构参考指令按档位切换（轻=只借语感，中/重=参考节奏但结构由本章决定）', async () => {
    const light = await generateChapterWithStrength('light', 5);
    expect(light.prompt).toContain('只参考样本的语感与句长，不复制其结构。');
    expect(light.prompt).not.toContain('本章的结构由本章的事件与人物决定');

    const heavy = await generateChapterWithStrength('heavy', 6);
    expect(heavy.prompt).toContain('可参考样本的叙事节奏与场景转换的手感，但本章的结构由本章的事件与人物决定，不照搬原句。');
  });

  it('档案没有样本时不编造样本段（空段不写 manifest，也不给结构指令）', async () => {
    const second = await authoring.createWork({ title: '无样本作品' });
    const secondWorkId = second.work.id;
    const l0 = await authoring.createOutline({
      workId: secondWorkId,
      level: 'L0',
      payload: { genre: '都市', theme: '通勤', centralConflict: '末班车', ending: '和解', pov: '第一人称' },
    });
    await authoring.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId: secondWorkId,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ no: 1 }] },
    });
    await authoring.confirmOutline(l1.id);
    const outline = await authoring.createOutline({
      workId: secondWorkId,
      level: 'L2',
      parentId: null,
      chapters: [{ chapterNo: 1, title: '末班车' }],
    });
    await authoring.confirmOutline(outline.id);
    const chapter = await chapters.createChapter({ workId: secondWorkId, chapterNo: 1, title: '末班车' });

    prompts.length = 0;
    const started = await runtime.startGeneration(chapter.id, { idempotencyKey: 'no-sample' });
    await runtime.drain();
    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.status).toBe('completed');
    const prompt = prompts[0] ?? '';
    expect(prompt).not.toContain('【L3 样本】');
    expect(prompt).not.toContain('只参考样本的语感与句长');
    const manifest = (generation?.contextManifest ?? {}) as { segments: { kind: string }[] };
    expect(manifest.segments.some((segment) => segment.kind === 'sample')).toBe(false);
  });

  it('坏样本形状（非字符串/null）被丢弃，不影响生成', async () => {
    const dirty = await authoring.createWork({ title: '脏样本作品' });
    await authoring.createArchive(dirty.work.id, {
      sourceKind: 'reference',
      style: {
        avgSentenceLen: null,
        sentenceCv: null,
        dialogueRatio: null,
        metaphorDensity: null,
        idiomDensity: null,
        pov: null,
        paragraphRhythm: null,
        features: null,
        samples: [null, 42, '  ', '可用样本：灯下看信。', '可用样本：灯下看信。', '第二段可用。'],
      },
    });
    const l0 = await authoring.createOutline({
      workId: dirty.work.id,
      level: 'L0',
      payload: { genre: '悬疑', theme: '信', centralConflict: '追查', ending: '留真', pov: '第三人称' },
    });
    await authoring.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId: dirty.work.id,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ no: 1 }] },
    });
    await authoring.confirmOutline(l1.id);
    const outline = await authoring.createOutline({
      workId: dirty.work.id,
      level: 'L2',
      parentId: null,
      chapters: [{ chapterNo: 1, title: '脏样本章' }],
    });
    await authoring.confirmOutline(outline.id);
    const chapter = await chapters.createChapter({ workId: dirty.work.id, chapterNo: 1, title: '脏样本章' });

    prompts.length = 0;
    const started = await runtime.startGeneration(chapter.id, { idempotencyKey: 'dirty-sample' });
    await runtime.drain();
    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.status).toBe('completed');
    const manifest = (generation?.contextManifest ?? {}) as {
      segments: { kind: string; count: number; originalCount: number }[];
    };
    const sample = manifest.segments.find((segment) => segment.kind === 'sample');
    // 6 个候选 → 去空去重后 2 段可用；重档上限 5 不再虚报条目。
    expect(sample?.count).toBe(2);
    expect(sample?.originalCount).toBe(2);
    expect(prompts[0] ?? '').toContain('可用样本：灯下看信。');
  });
});
