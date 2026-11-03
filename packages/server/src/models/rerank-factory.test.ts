import type { ModelConfigRecord, RepositorySet } from '@novel/storage';
import { describe, expect, it } from 'vitest';

import { resolveRerank } from './rerank-factory';

function record(partial: Partial<ModelConfigRecord>): ModelConfigRecord {
  return {
    id: 'rerank-1',
    mode: 'byok',
    provider: 'tei',
    kind: 'rerank',
    modelName: 'bge-reranker-v2-m3',
    baseUrl: 'http://127.0.0.1:8090',
    keyLast4: null,
    capabilities: null,
    status: 'verified',
    priority: 0,
    ...partial,
  };
}

function reposWith(items: readonly ModelConfigRecord[]): RepositorySet {
  return { models: { listByKind: async () => items } } as unknown as RepositorySet;
}

function reposWithRoute(
  items: readonly ModelConfigRecord[],
  primaryModelId: string | null,
): RepositorySet {
  return {
    models: { listByKind: async () => items },
    modelRoutes: {
      get: async (taskType: string) =>
        taskType === 'rerank'
          ? { taskType, primaryModelId, fallbackModelIds: [], params: null }
          : null,
    },
  } as unknown as RepositorySet;
}

describe('resolveRerank', () => {
  it('候选数从模型配置 capabilities.candidateLimit 读取', async () => {
    const resolved = await resolveRerank(
      reposWith([record({ capabilities: { candidateLimit: 30 } })]),
      null,
    );
    expect(resolved?.provider.model).toBe('bge-reranker-v2-m3');
    expect(resolved?.candidateLimit).toBe(30);
  });

  it('未配置候选数 → 默认 50；越界值夹紧', async () => {
    expect((await resolveRerank(reposWith([record({})]), null))?.candidateLimit).toBe(50);
    expect(
      (await resolveRerank(reposWith([record({ capabilities: { candidateLimit: 5000 } })]), null))
        ?.candidateLimit,
    ).toBe(100);
  });

  it('没有 baseUrl 的重排配置被忽略 → null（检索不重排）', async () => {
    expect(await resolveRerank(reposWith([record({ baseUrl: null })]), null)).toBeNull();
    expect(await resolveRerank(reposWith([]), null)).toBeNull();
  });

  it('槽位路由存在时精确选择，不按 priority 换成另一条重排服务', async () => {
    const low = record({ id: 'low', priority: 0, modelName: 'low-model' });
    const high = record({ id: 'high', priority: 99, modelName: 'high-model' });
    const resolved = await resolveRerank(reposWithRoute([low, high], 'low'), null);
    expect(resolved?.provider.model).toBe('low-model');
  });

  it('重排槽位主模型为空 = 主动关闭重排', async () => {
    expect(
      await resolveRerank(reposWithRoute([record({})], null), null),
    ).toBeNull();
  });
});
