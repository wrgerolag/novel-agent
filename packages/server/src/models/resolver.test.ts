/**
 * 模型解析单测（S2-API-01）：
 * - chat：只选有 baseUrl 且 KeyVault 能解出 Key 的配置；
 * - embedding：有 Key 的优先，全无 Key 时回退无 Key 配置（本机 Ollama 没有鉴权）；
 * - 优先 preferredMode（byok/platform），同 mode 按 priority；
 * - 全部不可用 → null（调用方据此返回 E_KEY_MISSING）。
 */
import { describe, expect, it } from 'vitest';
import { MemoryVault } from '@novel/storage';
import type { ModelConfigRecord, RepositorySet } from '@novel/storage';
import { resolveChatCandidates, resolveChatModel, resolveEmbeddingModel } from './resolver';

function config(overrides: Partial<ModelConfigRecord> & { id: string }): ModelConfigRecord {
  return {
    id: overrides.id,
    mode: overrides.mode ?? 'byok',
    provider: overrides.provider ?? 'deepseek',
    kind: overrides.kind ?? 'chat',
    modelName: overrides.modelName ?? 'deepseek-chat',
    baseUrl: overrides.baseUrl === undefined ? 'https://api.deepseek.com/v1' : overrides.baseUrl,
    keyLast4: overrides.keyLast4 ?? '1234',
    capabilities: overrides.capabilities ?? null,
    status: overrides.status ?? 'verified',
    priority: overrides.priority ?? 0,
  };
}

function reposOf(
  models: readonly ModelConfigRecord[],
  routes: Record<string, { primaryModelId: string | null; fallbackModelIds: readonly string[] }> = {},
): RepositorySet {
  return {
    models: {
      listByKind: async (kind: string) => models.filter((model) => model.kind === kind),
    },
    modelRoutes: {
      get: async (taskType: string) => {
        const route = routes[taskType];
        return route === undefined
          ? null
          : { taskType, primaryModelId: route.primaryModelId, fallbackModelIds: route.fallbackModelIds, params: null };
      },
    },
  } as unknown as RepositorySet;
}

describe('resolveChatModel', () => {
  it('选出有 Key 的配置并装配网关', async () => {
    const vault = new MemoryVault();
    await vault.set('m1', 'sk-real-key', 'deepseek');
    const resolved = await resolveChatModel(reposOf([config({ id: 'm1' })]), vault);
    expect(resolved?.config.id).toBe('m1');
    expect(resolved?.gateway.model).toBe('deepseek-chat');
    expect(resolved?.apiKey).toBe('sk-real-key');
  });

  it('Key 缺失 / baseUrl 缺失 → 跳过；全无可用 → null', async () => {
    const vault = new MemoryVault();
    const noKey = await resolveChatModel(
      reposOf([config({ id: 'm1' }), config({ id: 'm2' })]),
      vault,
    );
    expect(noKey).toBeNull();

    await vault.set('m2', 'sk-2', 'deepseek');
    const withBadBase = await resolveChatModel(
      reposOf([config({ id: 'm1', baseUrl: null }), config({ id: 'm2', baseUrl: null })]),
      vault,
    );
    expect(withBadBase).toBeNull();
  });

  it('本机回环 chat 没有 Key 也进候选（远端没 Key 仍不进，避免 401 混进故障切换链）', async () => {
    const local = config({
      id: 'c-local',
      provider: 'ollama',
      modelName: 'Hermes-4-14B',
      baseUrl: 'http://127.0.0.1:11434/v1',
      priority: 5,
    });
    const resolved = await resolveChatModel(reposOf([local]), null);
    expect(resolved?.config.id).toBe('c-local');
    expect(resolved?.apiKey).toBe('');

    // 有 Key 的远端与无 Key 的本机并存时，两者都进候选，顺序仍按声明的优先级
    const vault = new MemoryVault();
    await vault.set('m-remote', 'sk-real', 'deepseek');
    const both = await resolveChatCandidates(
      reposOf([local, config({ id: 'm-remote', priority: 10 })]),
      vault,
    );
    expect(both.map((item) => item.config.id)).toEqual(['m-remote', 'c-local']);

    // 远端缺 Key：维持原口径直接跳过
    expect(await resolveChatModel(reposOf([config({ id: 'm-remote' })]), null)).toBeNull();
  });

  it('优先 byok；同 mode 内按 priority 降序', async () => {
    const vault = new MemoryVault();
    await vault.set('p1', 'sk-platform', 'qwen');
    await vault.set('b1', 'sk-byok-low', 'deepseek');
    await vault.set('b2', 'sk-byok-high', 'deepseek');
    const models = [
      config({ id: 'p1', mode: 'platform', priority: 99, provider: 'qwen', modelName: 'qwen-long' }),
      config({ id: 'b1', priority: 1 }),
      config({ id: 'b2', priority: 10 }),
    ];
    const resolved = await resolveChatModel(reposOf(models), vault);
    expect(resolved?.config.id).toBe('b2');
    const platformPreferred = await resolveChatModel(reposOf(models), vault, 'platform');
    expect(platformPreferred?.config.id).toBe('p1');
  });

  it('vault 为 null → null（调用方返回 E_KEY_MISSING）', async () => {
    expect(await resolveChatModel(reposOf([config({ id: 'm1' })]), null)).toBeNull();
  });

  it('平台托管：用户无 Key，服务端 Key 生效（NOVEL_PLATFORM_KEY*）', async () => {
    const models = [config({ id: 'p1', mode: 'platform', provider: 'qwen', modelName: 'qwen-long' })];
    const resolved = await resolveChatModel(reposOf(models), null, {
      platformKeys: { qwen: 'sk-platform-qwen' },
    });
    expect(resolved?.config.id).toBe('p1');
    expect(resolved?.mode).toBe('platform');
    expect(resolved?.apiKey).toBe('sk-platform-qwen');

    // 通配 Key 兜底
    const wildcard = await resolveChatModel(reposOf(models), null, {
      platformKeys: { '*': 'sk-platform-any' },
    });
    expect(wildcard?.apiKey).toBe('sk-platform-any');

    // 无平台 Key 且无 Vault → 不可用
    expect(await resolveChatModel(reposOf(models), null, { platformKeys: {} })).toBeNull();
  });

  it('任务路由：主模型优先于全局优先级；候选顺序 = 主 → 备 → 其余', async () => {
    const vault = new MemoryVault();
    for (const id of ['m-low', 'm-high', 'm-backup']) await vault.set(id, `sk-${id}`, 'deepseek');
    const models = [
      config({ id: 'm-low', priority: 1 }),
      config({ id: 'm-high', priority: 99 }),
      config({ id: 'm-backup', priority: 0 }),
    ];
    const repos = reposOf(models, {
      writer: { primaryModelId: 'm-low', fallbackModelIds: ['m-backup'] },
    });
    const candidates = await resolveChatCandidates(repos, vault, { taskType: 'writer' });
    expect(candidates.map((item) => item.config.id)).toEqual(['m-low', 'm-backup', 'm-high']);
    expect(candidates[0]?.taskType).toBe('writer');
  });

  it('任务路由缺配时用同义路由（writer ↔ chapter_write）', async () => {
    const vault = new MemoryVault();
    await vault.set('m1', 'sk-1', 'deepseek');
    await vault.set('m2', 'sk-2', 'deepseek');
    const models = [config({ id: 'm1', priority: 50 }), config({ id: 'm2', priority: 1 })];
    const repos = reposOf(models, {
      chapter_write: { primaryModelId: 'm2', fallbackModelIds: [] },
    });
    const candidates = await resolveChatCandidates(repos, vault, { taskType: 'writer' });
    expect(candidates[0]?.config.id).toBe('m2');
  });
});

describe('resolveEmbeddingModel', () => {
  const embedding = (overrides: Partial<ModelConfigRecord> & { id: string }) =>
    config({
      ...overrides,
      kind: 'embedding',
      baseUrl: overrides.baseUrl === undefined ? 'http://127.0.0.1:11434/v1' : overrides.baseUrl,
      provider: overrides.provider ?? 'ollama',
      modelName: overrides.modelName ?? 'qwen3-embedding:4b',
    });

  it('本机服务没有 Key：无 Vault 也照样选出配置（apiKey 为空串）', async () => {
    const resolved = await resolveEmbeddingModel(reposOf([embedding({ id: 'e1' })]), null);
    expect(resolved?.config.id).toBe('e1');
    expect(resolved?.apiKey).toBe('');
  });

  it('有 Key 的优先，全无 Key 才回退（不因为某条没 Key 就整条链路当没配）', async () => {
    const vault = new MemoryVault();
    await vault.set('e2', 'sk-remote', 'qwen');
    const models = [embedding({ id: 'e1', priority: 90 }), embedding({ id: 'e2', priority: 1 })];
    const resolved = await resolveEmbeddingModel(reposOf(models), vault);
    expect(resolved?.config.id).toBe('e2');
    expect(resolved?.apiKey).toBe('sk-remote');
  });

  it('disabled 或没有 baseUrl 的配置不参与回退', async () => {
    const disabled = await resolveEmbeddingModel(
      reposOf([embedding({ id: 'e1', status: 'disabled' })]),
      null,
    );
    expect(disabled).toBeNull();
    expect(await resolveEmbeddingModel(reposOf([embedding({ id: 'e2', baseUrl: null })]), null)).toBeNull();
  });

  it('槽位路由存在时精确选择主模型，不按 priority / 有无 Key 改选另一条', async () => {
    const vault = new MemoryVault();
    await vault.set('e2', 'sk-remote', 'qwen');
    const models = [embedding({ id: 'e1', priority: 90 }), embedding({ id: 'e2', priority: 1 })];
    const resolved = await resolveEmbeddingModel(
      reposOf(models, { embedding: { primaryModelId: 'e1', fallbackModelIds: [] } }),
      vault,
    );
    expect(resolved?.config.id).toBe('e1');
    expect(resolved?.apiKey).toBe('');
  });

  it('向量槽位主模型为空 = 主动解绑，不回退到其它嵌入模型', async () => {
    const models = [embedding({ id: 'e1' }), embedding({ id: 'e2' })];
    const resolved = await resolveEmbeddingModel(
      reposOf(models, { embedding: { primaryModelId: null, fallbackModelIds: [] } }),
      null,
    );
    expect(resolved).toBeNull();
  });

  it('已有显式对话路由时，未选中的本机模型不进入兜底候选池', async () => {
    const vault = new MemoryVault();
    await vault.set('cloud', 'sk-cloud', 'deepseek');
    const cloud = config({ id: 'cloud', priority: 1 });
    const local = config({
      id: 'local',
      priority: 99,
      baseUrl: 'http://127.0.0.1:8137/v1',
      provider: 'llamacpp',
      modelName: 'local-a',
    });
    const candidates = await resolveChatCandidates(
      reposOf([cloud, local], { writer: { primaryModelId: 'cloud', fallbackModelIds: [] } }),
      vault,
      { taskType: 'writer' },
    );
    expect(candidates.map((item) => item.config.id)).toEqual(['cloud']);
  });

  it('大纲/摘要任务可以复用已选中的本机主笔槽位', async () => {
    const vault = new MemoryVault();
    await vault.set('cloud', 'sk-cloud', 'deepseek');
    const cloud = config({ id: 'cloud', priority: 1 });
    const local = config({
      id: 'local',
      priority: 0,
      baseUrl: 'http://127.0.0.1:8137/v1',
      provider: 'llamacpp',
      modelName: 'local-a',
    });
    const candidates = await resolveChatCandidates(
      reposOf([cloud, local], { writer: { primaryModelId: 'local', fallbackModelIds: [] } }),
      vault,
      { taskType: 'outline' },
    );
    expect(candidates.map((item) => item.config.id)).toContain('local');
  });

  it('主笔走云端时，其它任务不会捡起未运行的本机模型', async () => {
    const vault = new MemoryVault();
    await vault.set('cloud', 'sk-cloud', 'deepseek');
    const cloud = config({ id: 'cloud', priority: 1 });
    const local = config({
      id: 'local',
      priority: 99,
      baseUrl: 'http://127.0.0.1:8137/v1',
      provider: 'llamacpp',
      modelName: 'local-a',
    });
    const candidates = await resolveChatCandidates(
      reposOf([cloud, local], { writer: { primaryModelId: 'cloud', fallbackModelIds: [] } }),
      vault,
      { taskType: 'outline' },
    );
    expect(candidates.map((item) => item.config.id)).not.toContain('local');
  });
});
