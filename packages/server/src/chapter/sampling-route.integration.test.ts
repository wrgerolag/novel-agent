/**
 * 主笔路由参数 → 网关请求的透传验证（本机模型的前置能力）。
 *
 * 断言对象是**实际发出的 ChatRequest**，不是落库字段：
 * 「参数存进库但没人发」与「发了但被越界值悄悄改掉」这两类缺陷，只有看请求体才拦得住。
 * 三条用例分别覆盖：合法值全发、越界值丢掉但整章照样完成、没有路由参数时一个采样键都不发。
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

const logger = createLogger('sampling-route-it', 'error');
const WRITER_TEXT = '雨停了，她把窗户推开一条缝。'.repeat(40);

let db: TestDb;
let repos: RepositorySet;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let writerId = '';
let chapterNo = 0;
const sent: ChatRequest[] = [];
/** 网关实际返回的结果（诊断用：结束原因有没有真的从 provider 透出来）。 */
const results: { finishReason: string | null; text: string }[] = [];
/** 下一次假响应要给的结束原因（`length` 用来复现「输出上限截断」）。 */
let finishOverride: string | null = null;

function candidates(): readonly FailoverCandidate[] {
  const gateway = createFakeGateway(
    Array.from({ length: 12 }, () => ({
      text: WRITER_TEXT,
      tokensIn: 800,
      tokensOut: 400,
      finishReason: finishOverride ?? 'stop',
    })),
    { model: 'local-writer', provider: 'fake' },
  );
  const recorder: FailoverCandidate['gateway'] = {
    provider: gateway.provider,
    model: gateway.model,
    streamChat(request: ChatRequest, onChunk?: ChunkHandler) {
      sent.push(request);
      return gateway.streamChat(request, onChunk).then((result) => {
        results.push(result);
        return result;
      });
    },
  };
  return [{ gateway: recorder, modelId: writerId, modelName: 'local-writer', mode: 'byok' }];
}

/** 写「主笔」路由的参数袋（params 就是采样旋钮的存放处）。 */
async function setWriterRouteParams(params: Record<string, unknown> | null): Promise<void> {
  await repos.modelRoutes.upsert({
    taskType: 'writer',
    primaryModelId: writerId,
    fallbackModelIds: [],
    params,
  });
}

/** 走一次真实生成，返回那次请求与生成记录 id。`wordTarget` 用来模拟章纲里作者/AI 写的目标字数。 */
async function generateOnce(
  key: string,
  wordTarget?: number,
): Promise<{ request: ChatRequest; generationId: string }> {
  chapterNo += 1;
  const chapter = await chapters.createChapter({ workId, chapterNo, title: `采样章 ${String(chapterNo)}` });
  const outline = await authoring.createOutline({
    workId,
    level: 'L2',
    parentId: null,
    chapters: [{ chapterNo, title: chapter.title ?? '', ...(wordTarget === undefined ? {} : { wordTarget }) }],
  });
  await authoring.confirmOutline(outline.id);
  const before = sent.length;
  const started = await runtime.startGeneration(chapter.id, { idempotencyKey: key });
  await runtime.drain();
  const generation = await chapters.getGeneration(started.generationId);
  expect(generation?.status, `${key} 应生成完成`).toBe('completed');
  expect(sent.length, `${key} 应发出一次请求`).toBe(before + 1);
  return { request: sent[before] as ChatRequest, generationId: started.generationId };
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-sampling-route-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);
  const vault = new MemoryVault();

  const writer = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'local-writer',
    baseUrl: 'http://127.0.0.1:8137/v1',
    keyLast4: '8137',
    capabilities: { stream: true },
    status: 'verified',
    priority: 10,
  });
  writerId = writer.id;
  await vault.set(writerId, 'sk-writer', 'fake');

  const work = await authoring.createWork({ title: '采样透传作品' });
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

describe('主笔路由参数透传到网关请求', () => {
  it('合法参数原样发出，含关思考（think=off → sampling.think）', async () => {
    await setWriterRouteParams({ top_p: 0.9, repeat_penalty: 1.12, seed: 7, think: 'off' });
    const { request } = await generateOnce('sampling-ok');
    expect(request.sampling).toEqual({ topP: 0.9, repeatPenalty: 1.12, seed: 7, think: 'off' });
  });

  it('越界值只丢自己：坏 top_p 不影响其余旋钮，整章照样完成', async () => {
    await setWriterRouteParams({ top_p: 0, repeat_penalty: 1.1, think: 'off' });
    const { request } = await generateOnce('sampling-partial');
    expect(request.sampling).toEqual({ repeatPenalty: 1.1, think: 'off' });
  });

  it('没有路由参数时不发任何采样字段（沿用网关默认，不凭空造值）', async () => {
    await setWriterRouteParams(null);
    const { request } = await generateOnce('sampling-none');
    expect(request.sampling).toBeUndefined();
  });

  it('模型声明 24K 窗口 + 自报 token 系数时：窗口/预留/请求上限/k 四处都按配置走', async () => {
    await repos.models.update(writerId, {
      capabilities: { stream: true, context_window: 24_576, token_ratio: 1.4 },
    });
    await setWriterRouteParams(null);
    try {
      const { request, generationId } = await generateOnce('window-24k');
      // 单章统一 4000 字 → ceil(4000/1.7*1.2)=2824；窗口 24K 下 9% 只有 1769，必须被保底抬到 2824
      expect(request.maxTokens).toBe(2824);
      const generation = await chapters.getGeneration(generationId);
      const manifest = generation?.contextManifest as
        | { modelWindow?: number; reservedOutputTokens?: number; ratio?: number; calibratedK?: number }
        | null;
      expect(manifest?.modelWindow, '窗口必须按模型配置读，不能再用写死的 128K').toBe(24_576);
      expect(manifest?.reservedOutputTokens).toBe(2824);
      expect(manifest?.ratio ?? 0).toBeLessThan(0.8);
      expect(manifest?.calibratedK, 'k 必须来自 capabilities.token_ratio').toBe(1.4);
    } finally {
      await repos.models.update(writerId, { capabilities: { stream: true } });
    }
  });

  it('结束原因是 length 时：正文照提交，但必须发 warning{E_BODY_TRUNCATED}', async () => {
    await setWriterRouteParams(null);
    finishOverride = 'length';
    const before = results.length;
    try {
      const { generationId } = await generateOnce('sampling-truncated');
      const got = results[before] as { finishReason: string | null; text: string };
      expect(got.finishReason, '假网关的结束原因要真的透出来，否则这条用例测的是空气').toBe('length');
      const frames = runtime.hub
        .frames(generationId)
        .filter((frame) => frame.event === 'warning')
        .map((frame) => JSON.parse(frame.data) as { code?: string; chars?: number });
      const truncation = frames.find((data) => data.code === 'E_BODY_TRUNCATED');
      expect(truncation, `截断必须留痕，不能蒙混成完稿（实际 warning：${JSON.stringify(frames)}）`).toBeDefined();
      expect(truncation?.chars, '警告要带正文字数').toBeGreaterThan(0);
    } finally {
      finishOverride = null;
    }
  });

  it('本章目标字数以章纲为准：写 5000 就按 5000 要输出预算，没写才用统一口径 4000', async () => {
    await setWriterRouteParams(null);
    const withTarget = await generateOnce('target-from-outline', 5000);
    // 此前这里写死 3000：章纲填多少都不生效，输出预留也跟着错
    expect(withTarget.request.maxTokens).toBe(3530);
    expect(JSON.stringify(withTarget.request.messages)).toContain('目标 5000 字');

    const withoutTarget = await generateOnce('target-default', undefined);
    expect(withoutTarget.request.maxTokens).toBe(2824);
    expect(JSON.stringify(withoutTarget.request.messages)).toContain('目标 4000 字');
  });
});
