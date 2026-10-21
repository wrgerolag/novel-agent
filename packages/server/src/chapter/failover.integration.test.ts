/**
 * 故障切换真库集成测试（S2-AI-01 / EX-04，PG 5433 + FakeProvider，0 真实网络）。
 *
 * 验收：
 * - 主模型 500 ×3 → 备用成功：`generation_attempts` 4 行、`attempt_no` 1..4；
 * - `events.model_switched` 1 条；
 * - 切换后当前任务状态不变（completed）、实际模型写入 `generations.model_id`；
 * - 路由已持久化为主=备用，后续章解析到备用模型。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createFakeGateway, type FailoverCandidate } from '@novel/ai-engine';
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
import { resolveChatCandidates } from '../models/resolver';

const logger = createLogger('failover-it', 'error');
const TEXT = '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。'.repeat(20);

let db: TestDb;
let repos: RepositorySet;
let vault: MemoryVault;
let runtime: ChapterRuntime;
let authoring: ReturnType<typeof createAuthoringStore>;
let chapters: ReturnType<typeof createChapterStore>;
let workId = '';
let chapter1 = '';
let chapter2 = '';
let primaryId = '';
let backupId = '';
let dataDir = '';

let preferred: 'primary' | 'backup' = 'primary';
let primaryCalls = 0;
let backupCalls = 0;

function candidates(): readonly FailoverCandidate[] {
  const primaryGateway = createFakeGateway(
    Array.from({ length: 10 }, () => ({ text: '', error: 'E_UPSTREAM' as const })),
    { model: 'primary-x', provider: 'fake' },
  );
  const backupGateway = createFakeGateway(
    Array.from({ length: 10 }, () => ({ text: TEXT })),
    { model: 'backup-y', provider: 'fake' },
  );
  const primary: FailoverCandidate = {
    gateway: {
      ...primaryGateway,
      streamChat: async (request, onChunk) => {
        primaryCalls += 1;
        return primaryGateway.streamChat(request, onChunk);
      },
    },
    modelId: primaryId,
    modelName: 'primary-x',
    mode: 'byok',
  };
  const backup: FailoverCandidate = {
    gateway: {
      ...backupGateway,
      streamChat: async (request, onChunk) => {
        backupCalls += 1;
        return backupGateway.streamChat(request, onChunk);
      },
    },
    modelId: backupId,
    modelName: 'backup-y',
    mode: 'byok',
  };
  // 模拟 resolver 在路由持久化后的排序（真实读取见文末 resolveChatCandidates 断言）
  return preferred === 'primary' ? [primary, backup] : [backup];
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-failover-'));
  const config = { ...loadConfig(), fakeModel: false, dataDir };
  repos = createRepositories(db.pool as unknown as PgPool, { dataDir });
  vault = new MemoryVault();
  authoring = createAuthoringStore(db.pool as never);
  chapters = createChapterStore(db.pool as never);

  const primary = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'primary-x',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '1111',
    status: 'verified',
    priority: 10,
  });
  primaryId = primary.id;
  await vault.set(primaryId, 'sk-primary', 'fake');
  const backup = await repos.models.create({
    mode: 'byok',
    provider: 'fake',
    kind: 'chat',
    modelName: 'backup-y',
    baseUrl: 'https://example.invalid/v1',
    keyLast4: '2222',
    status: 'verified',
    priority: 5,
  });
  backupId = backup.id;
  await vault.set(backupId, 'sk-backup', 'fake');

  const work = await authoring.createWork({ title: '故障切换作品' });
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
      { chapterNo: 1, title: '雨停之后' },
      { chapterNo: 2, title: '匿名档案' },
    ],
  });
  await authoring.confirmOutline(l2.id);
  chapter1 = (await chapters.createChapter({ workId, chapterNo: 1 })).id;
  chapter2 = (await chapters.createChapter({ workId, chapterNo: 2 })).id;

  runtime = createChapterRuntime({
    config,
    logger,
    pool: db.pool as never,
    candidateFactory: candidates,
    failoverRetryDelayMs: 0,
  });
});

afterAll(async () => {
  await runtime.drain();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-AI-01 故障切换', () => {
  it('主模型 500 ×3 → 备用成功：4 条尝试、1 条事件、任务完成', async () => {
    const started = await runtime.startGeneration(chapter1, { idempotencyKey: 'failover-1' });
    await runtime.drain();
    preferred = 'backup';

    const attempts = await repos.generationAttempts.listByGeneration(started.generationId);
    expect(attempts.map((attempt) => attempt.attemptNo)).toEqual([1, 2, 3, 4]);
    expect(attempts.map((attempt) => attempt.modelId)).toEqual([
      primaryId,
      primaryId,
      primaryId,
      backupId,
    ]);
    expect(attempts.slice(0, 3).every((attempt) => attempt.errorCode === 'E_UPSTREAM')).toBe(true);
    expect(attempts[3]?.errorCode).toBeNull();
    expect(primaryCalls).toBe(3);
    expect(backupCalls).toBe(1);

    const events = await repos.events.listByName('model_switched', { workId });
    expect(events).toHaveLength(1);
    expect(events[0]?.props).toMatchObject({
      taskType: 'writer',
      fromModelId: primaryId,
      toModelId: backupId,
      attemptNo: 4,
    });

    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.modelId).toBe(backupId);
    expect(generation?.status).toBe('completed');
    const task = await repos.tasks.getById(started.taskId);
    expect(task?.status).toBe('completed');

    const frames = runtime.hub.frames(started.generationId).map((frame) => ({
      event: frame.event,
      data: JSON.parse(frame.data) as Record<string, unknown>,
    }));
    const done = frames.find((frame) => frame.event === 'done')?.data;
    expect(done).toMatchObject({ status: 'completed', switched: true, attempts: 4 });
    expect(frames.some((frame) => frame.event === 'warning' && frame.data.code === 'E_MODEL_SWITCHED')).toBe(
      true,
    );
  });

  it('路由已持久化：主=备用，备用列表含原主模型；解析器首选备用', async () => {
    const route = await repos.modelRoutes.get('writer');
    expect(route?.primaryModelId).toBe(backupId);
    expect(route?.fallbackModelIds).toEqual([primaryId]);

    const resolved = await resolveChatCandidates(repos, vault, { taskType: 'writer' });
    expect(resolved[0]?.config.id).toBe(backupId);
    expect(resolved[1]?.config.id).toBe(primaryId);
  });

  it('后续章使用已切换的模型（model_id = 备用），不再打主模型', async () => {
    const before = primaryCalls;
    const started = await runtime.startGeneration(chapter2, { idempotencyKey: 'failover-2' });
    await runtime.drain();

    const generation = await chapters.getGeneration(started.generationId);
    expect(generation?.modelId).toBe(backupId);
    expect(primaryCalls).toBe(before);
    expect((await repos.generationAttempts.listByGeneration(started.generationId)).length).toBe(1);
    expect(await repos.events.listByName('model_switched', { workId })).toHaveLength(1);
  });
});
