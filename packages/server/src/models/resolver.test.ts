/**
 * 模型解析单测（S2-API-01）：
 * - 只选有 baseUrl 且 KeyVault 能解出 Key 的配置；
 * - 优先 preferredMode（byok/platform），同 mode 按 priority；
 * - 全部不可用 → null（调用方据此返回 E_KEY_MISSING）。
 */
import { describe, expect, it } from 'vitest';
import { MemoryVault } from '@novel/storage';
import type { ModelConfigRecord, RepositorySet } from '@novel/storage';
import { resolveChatCandidates, resolveChatModel } from './resolver';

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
