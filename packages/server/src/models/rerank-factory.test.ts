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
});
