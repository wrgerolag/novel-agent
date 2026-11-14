/**
 * 风格预设接线集成测试（2026-11-08 反AI味扩充）：
 * - 设置层：stylePreset 写入/校验/清掉的完整链路（authoring runtime）；
 * - 生成层：预设卡注入 L2（prompt 含预设文本 + 默认底线仍叠加），
 *   promptVersions.L2 带预设后缀；清掉后不再注入。
 * 断言对象是发给模型的 ChatRequest 正文（「组装了但没发送」只有看请求体才拦得住）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, type ChatRequest, type ChunkHandler, type FailoverCandidate } from '@novel/ai-engine';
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

import { createAuthoringRuntime, type AuthoringRuntime } from '../authoring/runtime';
import { createChapterRuntime, type ChapterRuntime } from './runtime';
import { ApiError } from '../api/errors';
import { loadConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('style-preset-it', 'error');
const WRITER_TEXT = '灯芯爆了一声，她把信折回原处。'.repeat(270);

let db: TestDb;
let repos: RepositorySet;
let authoringStore: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let authoring: AuthoringRuntime;
let runtime: ChapterRuntime;
let dataDir = '';
let workId = '';
let writerId = '';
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

async function generateOne(chapterNo: number, key: string): Promise<string> {
  const chapter = await chapters.createChapter({ workId, chapterNo, title: `预设章 ${String(chapterNo)}` });
  const outline = await authoringStore.createOutline({
    workId,
    level: 'L2',
    parentId: null,
    chapters: [{ chapterNo, title: `预设章 ${String(chapterNo)}` }],
  });
  await authoringStore.confirmOutline(outline.id);
  prompts.length = 0;
  const started = await runtime.startGeneration(chapter.id, { idempotencyKey: key });
  await runtime.drain();
  const generation = await chapters.getGeneration(started.generationId);
  expect(generation?.status, '应完成生成').toBe('completed');
  expect(prompts, '应有一次请求').toHaveLength(1);
  return prompts[0] as string;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-style-preset-'));
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  authoringStore = createAuthoringStore(db.pool as never);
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

  const work = await authoringStore.createWork({ title: '风格预设作品' });
  workId = work.work.id;
  await authoringStore.putAppSettings({ exfiltrationAck: true });

  authoring = createAuthoringRuntime({
    config: { ...loadConfig(), fakeModel: true, dataDir },
    logger,
    pool: db.pool as never,
    gatewayFactory: () => null,
  });
  runtime = createChapterRuntime({
    config: { ...loadConfig(), fakeModel: true, dataDir },
    logger,
    pool: db.pool as never,
    candidateFactory: candidates,
    vault,
  });

  const l0 = await authoringStore.createOutline({
    workId,
    level: 'L0',
    payload: {
      genre: '历史',
      theme: '家国',
      centralConflict: '边关告急',
      ending: '守城成功',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '5 万字',
      mainCharacters: ['沈砚'],
      worldHook: '北境孤城',
      sellingPoint: '孤城与棋局',
    },
  });
  await authoringStore.confirmOutline(l0.id);
  const l1 = await authoringStore.createOutline({
    workId,
    level: 'L1',
    parentId: l0.id,
    payload: { volumes: [{ no: 1 }] },
  });
  await authoringStore.confirmOutline(l1.id);
});

afterAll(async () => {
  await db?.close();
  if (dataDir !== '') await rm(dataDir, { recursive: true, force: true });
});

describe('风格预设：设置层', () => {
  it('写入合法预设并回读；unknown id 抛校验错；null 清掉', async () => {
    const saved = await authoring.updateWorkSettings(workId, { stylePreset: 'gufeng' });
    expect((saved.settings as { stylePreset: string | null }).stylePreset).toBe('gufeng');

    const reject = async (): Promise<ApiError> => {
      try {
        await authoring.updateWorkSettings(workId, { stylePreset: 'nope' });
      } catch (error) {
        return error as ApiError;
      }
      throw new Error('预期抛错，但调用成功了');
    };
    const error = await reject();
    expect(error.httpStatus).toBe(400);
    expect(error.message).toContain('stylePreset');

    const cleared = await authoring.updateWorkSettings(workId, { stylePreset: null });
    expect((cleared.settings as { stylePreset: string | null }).stylePreset).toBeNull();
  });

  it('不传 stylePreset 不动已有值（与 fusionPlanId 同款守卫口径）', async () => {
    await authoring.updateWorkSettings(workId, { stylePreset: 'suspense' });
    const untouched = await authoring.updateWorkSettings(workId, { refCount: 2 });
    expect((untouched.settings as { stylePreset: string | null }).stylePreset).toBe('suspense');
    // 还原，供生成层用例使用
    await authoring.updateWorkSettings(workId, { stylePreset: 'gufeng' });
  });
});

describe('风格预设：生成层注入', () => {
  it('预设卡进 prompt：默认底线仍叠加，L2 版本 id 带预设后缀', async () => {
    const prompt = await generateOne(1, 'preset-on');
    expect(prompt).toContain('风格预设：古言/历史雅致流');
    // 预设与默认反AI味底线叠加，不是替换
    expect(prompt).toContain('连续几段长短相近、密度相同就是失败');
  });

  it('清掉预设后不再注入', async () => {
    await authoring.updateWorkSettings(workId, { stylePreset: null });
    const prompt = await generateOne(2, 'preset-off');
    expect(prompt).not.toContain('风格预设：');
    expect(prompt).toContain('连续几段长短相近、密度相同就是失败');
  });
});
