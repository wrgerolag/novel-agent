/**
 * 模型管理集成测试（S2-API-01，真库 5433 + MemoryVault）。
 *
 * 断言：
 * - 保存后 Key 只在 Vault，响应只回 key_last4；GET /models 不含明文 `sk-`/key_cipher；
 * - 同一唯一键重复保存 = 更新，不新增行；
 * - 测试接口返回可用性/延迟；Key 被删除后返回 409 E_KEY_MISSING；
 * - 删除模型同时删除 Vault 中的 Key。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryVault } from '@novel/storage';
import { withTestDb, type TestDb } from '@novel/storage/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { apiRoutes } from './api.route';
import { createAuthoringRuntime, type AuthoringRuntime } from '../authoring/runtime';
import { loadConfig, type AppConfig } from '../config';
import { createLogger } from '../logger';

const logger = createLogger('models-api-test', 'error');
const SECRET = 'sk-test-abcdef1234567890';

let app: FastifyInstance;
let db: TestDb;
let runtime: AuthoringRuntime;
let vault: MemoryVault;
let dataDir = '';

function dataOf(res: { body: string; statusCode: number }): Record<string, unknown> {
  const body = JSON.parse(res.body) as { code: unknown; data: unknown };
  if (body.code !== 0) throw new Error(`API 失败 ${String(res.statusCode)}: ${res.body}`);
  return body.data as Record<string, unknown>;
}

beforeAll(async () => {
  db = await withTestDb();
  dataDir = await mkdtemp(join(tmpdir(), 'novel-models-api-'));
  const config: AppConfig = { ...loadConfig(), fakeModel: true, dataDir };
  vault = new MemoryVault();
  runtime = createAuthoringRuntime({ config, logger, pool: db.pool, vault });
  app = Fastify({ logger: false });
  await app.register(apiRoutes, { prefix: '/api/v1', runtime, logger });
  await app.ready();
});

afterAll(async () => {
  await runtime.drain().catch(() => undefined);
  await app.close();
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('S2-API-01 模型管理', () => {
  let modelId = '';

  it('保存模型：Key 入 Vault，响应只回 last4', async () => {
    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        mode: 'byok',
        provider: 'deepseek',
        kind: 'chat',
        modelName: 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com/v1',
        key: SECRET,
        capabilities: { context_len: 128000 },
      },
    });
    expect(saved.statusCode).toBe(201);
    const data = dataOf(saved);
    modelId = String(data.id);
    expect(data.keyLast4).toBe('7890');
    expect(data.hasKey).toBe(true);
    expect(saved.body).not.toContain(SECRET);
    expect(await vault.get(modelId)).toBe(SECRET);
  });

  it('GET /models 不含明文 Key / key_cipher', async () => {
    const listed = await app.inject({ method: 'GET', url: '/api/v1/models' });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(SECRET);
    expect(listed.body).not.toContain('key_cipher');
    const items = (dataOf(listed) as { items: { id: string; keyLast4: string }[] }).items;
    expect(items.find((item) => item.id === modelId)?.keyLast4).toBe('7890');
  });

  it('同一唯一键重复保存 → 更新而不是新增', async () => {
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        mode: 'byok',
        provider: 'deepseek',
        kind: 'chat',
        modelName: 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com/v1',
        priority: 5,
      },
    });
    expect(again.statusCode).toBe(201);
    const list = await app.inject({ method: 'GET', url: '/api/v1/models' });
    expect((dataOf(list) as { items: unknown[] }).items).toHaveLength(1);
  });

  it('测试已保存模型：返回延迟并标记 verified（fake 模式）', async () => {
    const tested = await app.inject({ method: 'POST', url: `/api/v1/models/${modelId}/test` });
    expect(tested.statusCode).toBe(200);
    const data = dataOf(tested);
    expect(data.ok).toBe(true);
    expect(data.status).toBe('verified');
    expect(typeof data.latencyMs).toBe('number');
  });

  it('删除 Key 后测试返回 409 E_KEY_MISSING（模型仍在）', async () => {
    await vault.delete(modelId);
    const tested = await app.inject({ method: 'POST', url: `/api/v1/models/${modelId}/test` });
    expect(tested.statusCode).toBe(409);
    expect(JSON.parse(tested.body).code).toBe('E_KEY_MISSING');
    const list = await app.inject({ method: 'GET', url: '/api/v1/models' });
    expect((dataOf(list) as { items: unknown[] }).items).toHaveLength(1);
  });

  it('删除模型：同时删除 Vault Key，列表为空', async () => {
    await vault.set(modelId, SECRET, 'deepseek');
    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/models/${modelId}` });
    expect(removed.statusCode).toBe(200);
    expect(await vault.get(modelId)).toBeNull();
    const list = await app.inject({ method: 'GET', url: '/api/v1/models' });
    expect((dataOf(list) as { items: unknown[] }).items).toHaveLength(0);
  });

  it('embedding 模型可单独保存与测试', async () => {
    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        mode: 'byok',
        provider: 'qwen',
        kind: 'embedding',
        modelName: 'text-embedding-v3',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        key: 'sk-embedding-key-9999',
        capabilities: { dim: 1024 },
      },
    });
    expect(saved.statusCode).toBe(201);
    const record = dataOf(saved);
    expect(record.kind).toBe('embedding');
    const tested = await app.inject({ method: 'POST', url: `/api/v1/models/${String(record.id)}/test` });
    expect(tested.statusCode).toBe(200);
    expect(dataOf(tested).status).toBe('verified');
  });

  it('chat 模型缺 baseUrl → 400', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { mode: 'byok', provider: 'x', kind: 'chat', modelName: 'm' },
    });
    expect(bad.statusCode).toBe(400);
  });

});

describe('S2-API-02 任务路由与价目表', () => {
  let chatPrimary = '';
  let chatBackup = '';
  let embedId = '';

  async function createModel(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const saved = await app.inject({ method: 'POST', url: '/api/v1/models', payload });
    expect(saved.statusCode).toBe(201);
    return dataOf(saved);
  }

  beforeAll(async () => {
    const primary = await createModel({
      mode: 'byok',
      provider: 'deepseek',
      kind: 'chat',
      modelName: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      key: 'sk-primary-1111',
      priority: 10,
    });
    chatPrimary = String(primary.id);
    const backup = await createModel({
      mode: 'byok',
      provider: 'deepseek',
      kind: 'chat',
      modelName: 'deepseek-v4-pro',
      baseUrl: 'https://api.deepseek.com/v1',
      key: 'sk-backup-2222',
      priority: 5,
    });
    chatBackup = String(backup.id);
    const embed = await createModel({
      mode: 'platform',
      provider: 'qwen',
      kind: 'embedding',
      modelName: 'text-embedding-v3',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      capabilities: { dim: 1024 },
    });
    embedId = String(embed.id);
  });

  it('平台托管模型无需用户 Key（hasKey=false，响应不含明文）', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/v1/models' });
    const items = (dataOf(list) as { items: { id: string; mode: string; hasKey: boolean }[] }).items;
    const platform = items.find((item) => item.id === embedId);
    expect(platform?.mode).toBe('platform');
    expect(platform?.hasKey).toBe(false);
    expect(list.body).not.toContain('sk-');
  });

  it('GET /models/routes 返回 9 类（未配置也在列）', async () => {
    const listed = await app.inject({ method: 'GET', url: '/api/v1/models/routes' });
    expect(listed.statusCode).toBe(200);
    const items = (dataOf(listed) as { items: { taskType: string; configured: boolean }[] }).items;
    expect(items).toHaveLength(9);
    expect(items.map((item) => item.taskType)).toEqual([
      'outline',
      'chapter_write',
      'consistency_check',
      'embedding',
      'summary',
      'revise',
      'memory_extract',
      'writer',
      'fullbook_audit',
    ]);
    expect(items.every((item) => item.configured === false)).toBe(true);
  });

  it('保存主备路由：主/备模型回显、configured=true', async () => {
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/routes',
      payload: { taskType: 'writer', primaryModelId: chatPrimary, fallbackModelIds: [chatBackup] },
    });
    expect(saved.statusCode).toBe(200);
    const data = dataOf(saved);
    expect(data.configured).toBe(true);
    expect(data.primaryModelId).toBe(chatPrimary);
    expect(data.fallbackModelIds).toEqual([chatBackup]);

    const listed = await app.inject({ method: 'GET', url: '/api/v1/models/routes' });
    const items = (dataOf(listed) as { items: { taskType: string; configured: boolean; primary: { modelName: string } | null }[] }).items;
    const writer = items.find((item) => item.taskType === 'writer');
    expect(writer?.configured).toBe(true);
    expect(writer?.primary?.modelName).toBe('deepseek-flash');
  });

  it('路由类型不匹配 / 未知任务 → 400', async () => {
    const mismatch = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/routes',
      payload: { taskType: 'writer', primaryModelId: embedId },
    });
    expect(mismatch.statusCode).toBe(400);
    const unknown = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/routes',
      payload: { taskType: 'not_a_task', primaryModelId: chatPrimary },
    });
    expect(unknown.statusCode).toBe(400);
  });

  it('价目表：保存后可按生效时间读取（微元字符串）', async () => {
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/prices',
      payload: {
        modelName: 'deepseek-flash',
        inputPer1mMicro: '1000000',
        outputPer1mMicro: '2000000',
        cacheHitInputPer1mMicro: '200000',
        peakMultiplier: 2,
        windows: [{ days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00', multiplier: 2 }],
      },
    });
    expect(saved.statusCode).toBe(200);
    const data = dataOf(saved);
    expect(data.inputPer1mMicro).toBe('1000000');
    expect(data.cacheHitInputPer1mMicro).toBe('200000');
    const listed = await app.inject({ method: 'GET', url: '/api/v1/models/prices' });
    const items = (dataOf(listed) as { items: { modelName: string }[] }).items;
    expect(items.some((item) => item.modelName === 'deepseek-flash')).toBe(true);
  });

  it('价目表非法值 → 400（负数 / 非法时间窗）', async () => {
    const negative = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/prices',
      payload: { modelName: 'x', inputPer1mMicro: '-1', outputPer1mMicro: '1' },
    });
    expect(negative.statusCode).toBe(400);
    const badWindow = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/prices',
      payload: {
        modelName: 'x',
        inputPer1mMicro: '1',
        outputPer1mMicro: '1',
        windows: [{ start: '25:00', end: '26:00', multiplier: 2 }],
      },
    });
    expect(badWindow.statusCode).toBe(400);
  });
});
