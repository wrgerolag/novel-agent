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

  it('GET /models/routes 返回全部任务类型（未配置也在列）', async () => {
    const listed = await app.inject({ method: 'GET', url: '/api/v1/models/routes' });
    expect(listed.statusCode).toBe(200);
    const items = (dataOf(listed) as { items: { taskType: string; configured: boolean }[] }).items;
    expect(items).toHaveLength(10);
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
      'rerank',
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

describe('五槽模型编制 /model-slots', () => {
  const ids: Record<string, string> = {};

  async function create(payload: Record<string, unknown>): Promise<string> {
    const saved = await app.inject({ method: 'POST', url: '/api/v1/models', payload });
    expect(saved.statusCode).toBe(201);
    return String(dataOf(saved).id);
  }

  it('保存五个槽位并在 GET 回读；rerank 任务路由也出现', async () => {
    ids.writer = await create({
      mode: 'byok',
      provider: 'slot-test',
      kind: 'chat',
      modelName: 'slot-writer',
      baseUrl: 'https://api.example.com/v1',
      capabilities: { stream: true },
    });
    ids.auditor = await create({
      mode: 'byok',
      provider: 'slot-test',
      kind: 'chat',
      modelName: 'slot-auditor',
      baseUrl: 'https://api.example.com/v1',
      capabilities: { stream: true, json_schema: true },
    });
    ids.embedding = await create({
      mode: 'byok',
      provider: 'slot-test',
      kind: 'embedding',
      modelName: 'slot-embedding',
      baseUrl: 'https://api.example.com/v1',
      capabilities: { embedding_dim: 2560 },
    });
    ids.rerank = await create({
      mode: 'byok',
      provider: 'slot-test',
      kind: 'rerank',
      modelName: 'slot-rerank',
      baseUrl: 'https://api.example.com/v1',
    });

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: {
        writer: ids.writer,
        auditor: ids.auditor,
        memory: null,
        embedding: ids.embedding,
        rerank: ids.rerank,
      },
    });
    expect(saved.statusCode).toBe(200);
    const slots = (dataOf(saved) as { slots: Record<string, { id: string } | null> }).slots;
    expect(slots.writer?.id).toBe(ids.writer);
    expect(slots.auditor?.id).toBe(ids.auditor);
    expect(slots.embedding?.id).toBe(ids.embedding);
    expect(slots.rerank?.id).toBe(ids.rerank);
    expect(slots.memory).toBeNull();

    const listed = await app.inject({ method: 'GET', url: '/api/v1/model-slots' });
    const read = (dataOf(listed) as { slots: Record<string, { id: string } | null> }).slots;
    expect(read.writer?.id).toBe(ids.writer);
    expect(read.rerank?.id).toBe(ids.rerank);

    const routes = await app.inject({ method: 'GET', url: '/api/v1/models/routes' });
    const items = (dataOf(routes) as { items: { taskType: string; configured: boolean }[] }).items;
    const rerankRoute = items.find((item) => item.taskType === 'rerank');
    expect(rerankRoute?.configured).toBe(true);
  });

  it('检察官绑定缺 json_schema 的模型 → 409，且其它槽位不落库', async () => {
    const bad = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { writer: ids.writer, auditor: ids.writer },
    });
    expect(bad.statusCode).toBe(409);
    const body = JSON.parse(bad.body) as { code: string };
    expect(body.code).toBe('E_MODEL_SLOT_INVALID');
    const listed = await app.inject({ method: 'GET', url: '/api/v1/model-slots' });
    const slots = (dataOf(listed) as { slots: Record<string, { id: string } | null> }).slots;
    expect(slots.auditor?.id).toBe(ids.auditor);
  });

  it('向量维度不是 2560 → 409', async () => {
    const wrong = await create({
      mode: 'byok',
      provider: 'slot-test',
      kind: 'embedding',
      modelName: 'slot-embedding-1024',
      baseUrl: 'https://api.example.com/v1',
      capabilities: { embedding_dim: 1024 },
    });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { embedding: wrong },
    });
    expect(res.statusCode).toBe(409);
    expect((JSON.parse(res.body) as { code: string }).code).toBe('E_MODEL_SLOT_INVALID');
  });

  it('解绑重排后 GET 返回 null', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { rerank: null },
    });
    expect(res.statusCode).toBe(200);
    const slots = (dataOf(res) as { slots: Record<string, { id: string } | null> }).slots;
    expect(slots.rerank).toBeNull();
  });
});

describe('向量换模型守卫', () => {
  it('库里有旧模型向量时拒绝切换，并返回 E_EMBEDDING_REBUILD_REQUIRED', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        mode: 'byok',
        provider: 'slot-test',
        kind: 'embedding',
        modelName: 'slot-embedding-next',
        baseUrl: 'https://api.example.com/v1',
        capabilities: { embedding_dim: 2560 },
      },
    });
    const nextId = String(dataOf(created).id);
    const old = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        mode: 'byok',
        provider: 'slot-test',
        kind: 'embedding',
        modelName: 'slot-embedding-old',
        baseUrl: 'https://api.example.com/v1',
        capabilities: { embedding_dim: 2560 },
      },
    });
    const oldId = String(dataOf(old).id);
    await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { embedding: oldId },
    });
    const vector = `[${Array.from({ length: 2560 }, () => '0').join(',')}]`;
    await db.pool.query(
      `INSERT INTO chunk_vec (chunk_id, embedding, model_id, dim, scope, scope_id, work_id)
       VALUES (gen_random_uuid(), $1::halfvec, $2, 2560, 'ref', gen_random_uuid(), NULL)`,
      [vector, oldId],
    );
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { embedding: nextId },
    });
    expect(refused.statusCode).toBe(409);
    expect((JSON.parse(refused.body) as { code: string }).code).toBe('E_EMBEDDING_REBUILD_REQUIRED');
    const listed = await app.inject({ method: 'GET', url: '/api/v1/model-slots' });
    const slots = (dataOf(listed) as { slots: Record<string, { id: string } | null> }).slots;
    expect(slots.embedding?.id).toBe(oldId);
  });

  it('model_id 未留痕（NULL）的存量向量不再拦切换；登记过且属于另一模型才拦', async () => {
    // 2026-10-29 真机死结：写入路径以前从不登记 model_id，全库 45669 行都是 NULL，
    // 旧判据 `model_id IS DISTINCT FROM 新模型` 把 NULL 也算成"旧模型产物"，
    // 于是嵌入槽位永远保存不了，并把同一次 PUT 里的重排槽位一起回滚。
    const vector = `[${Array.from({ length: 2560 }, () => '0').join(',')}]`;
    async function embeddingModel(name: string): Promise<string> {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/models',
        payload: {
          mode: 'byok',
          provider: 'slot-test',
          kind: 'embedding',
          modelName: name,
          baseUrl: 'https://api.example.com/v1',
          capabilities: { embedding_dim: 2560 },
        },
      });
      return String(dataOf(created).id);
    }
    const insertVector = async (modelId: string | null): Promise<void> => {
      await db.pool.query(
        `INSERT INTO chunk_vec (chunk_id, embedding, model_id, dim, scope, scope_id, work_id)
         VALUES (gen_random_uuid(), $1::halfvec, $2, 2560, 'ref', gen_random_uuid(), NULL)`,
        [vector, modelId],
      );
    };

    await db.pool.query('DELETE FROM chunk_vec');
    const untracked = await embeddingModel('slot-embedding-untracked');
    await app.inject({ method: 'PUT', url: '/api/v1/model-slots', payload: { embedding: untracked } });
    await insertVector(null);

    const switched = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { embedding: await embeddingModel('slot-embedding-after-untracked') },
    });
    expect(switched.statusCode).toBe(200);

    // 换成"登记过、确实是另一个模型"的行，守卫必须仍然拦——放开 NULL 不等于放开判据
    const other = await embeddingModel('slot-embedding-other');
    await db.pool.query('UPDATE chunk_vec SET model_id = $1', [other]);
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { embedding: await embeddingModel('slot-embedding-third') },
    });
    expect(refused.statusCode).toBe(409);
    expect((JSON.parse(refused.body) as { code: string }).code).toBe('E_EMBEDDING_REBUILD_REQUIRED');
    await db.pool.query('DELETE FROM chunk_vec');
  });
});

describe('模型切换忙碌守卫', () => {
  it('有 running 生成时拒绝保存槽位，并在 GET 回报 activeTasks', async () => {
    const work = await db.pool.query<{ id: string }>(
      `INSERT INTO works (title) VALUES ('slot-busy-work') RETURNING id`,
    );
    const workId = work.rows[0]?.id as string;
    await db.pool.query(
      `INSERT INTO generations (work_id, kind, status) VALUES ($1, 'chapter', 'running')`,
      [workId],
    );
    const listed = await app.inject({ method: 'GET', url: '/api/v1/model-slots' });
    const data = dataOf(listed) as { activeTasks: number };
    expect(data.activeTasks).toBeGreaterThanOrEqual(1);
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { rerank: null },
    });
    expect(refused.statusCode).toBe(409);
    expect((JSON.parse(refused.body) as { code: string }).code).toBe('E_MODEL_SWITCH_BUSY');
    // 清理活跃任务，避免影响后续用例（同一测试文件共用 schema）。
    await db.pool.query("UPDATE generations SET status = 'failed' WHERE work_id = $1", [workId]);
  });
});

describe('本机模型兼容性守卫', () => {
  it('capabilities.local.compatible=false 的模型不能绑定主笔', async () => {
    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        mode: 'byok',
        provider: 'llamacpp',
        kind: 'chat',
        modelName: 'local-incompatible-test',
        baseUrl: 'http://127.0.0.1:8137/v1',
        capabilities: {
          stream: true,
          local: {
            runtime: 'llamacpp',
            artifactId: 'local-incompatible-test',
            compatible: false,
            compatibilityNote: 'Vulkan 崩溃',
          },
        },
      },
    });
    const id = String(dataOf(saved).id);
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/v1/model-slots',
      payload: { writer: id },
    });
    expect(refused.statusCode).toBe(409);
    expect((JSON.parse(refused.body) as { code: string }).code).toBe('E_MODEL_SLOT_INVALID');
  });
});
