/**
 * 模型解析单测（S2-API-01）：
 * - 只选有 baseUrl 且 KeyVault 能解出 Key 的配置；
 * - 优先 preferredMode（byok/platform），同 mode 按 priority；
 * - 全部不可用 → null（调用方据此返回 E_KEY_MISSING）。
 */
import { describe, expect, it } from 'vitest';
import { MemoryVault } from '@novel/storage';
import type { ModelConfigRecord, RepositorySet } from '@novel/storage';
import { resolveChatModel } from './resolver';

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

function reposOf(models: readonly ModelConfigRecord[]): RepositorySet {
  return {
    models: {
      listByKind: async () => [...models],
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
});
