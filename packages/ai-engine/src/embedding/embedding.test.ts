/**
 * 嵌入通道单测（S1-AI-03）：
 * ① 确定性哈希嵌入：同文本同向量、共享短语相似度更高、2 字查询可命中；
 * ② OpenAI 兼容 provider：批次顺序、维度校验、错误码映射、无 Key 不发鉴权头；
 * ③ 配置守卫：kind/baseUrl（Key 允许为空 = 本机服务）。
 */
import { describe, expect, it } from 'vitest';
import { ScriptedFetch } from '@novel/storage/probes/fakes';
import type { FetchStub, ModelConfigRecord } from '@novel/storage';
import { createEmbeddingProviderFromConfig } from './from-config';
import { cosineSimilarity } from '../sql/vector';
import { createHashEmbeddingProvider, hashEmbedding, hashSimilarity } from './hash';
import { createOpenAiCompatibleEmbeddingProvider } from './openai-compatible';

const TARGET = '雨落在瓦上，沈砚把那封信收进袖中，没有回头。';
const SAME = '沈砚把那封信收进袖中，屋外的雨还没有停。';
const OTHER = '掌柜的把灯芯挑亮了些，街上的雪下得比昨夜紧。';

function vectorOfLength(dim: number, fill = 0.01): number[] {
  return new Array<number>(dim).fill(fill);
}

describe('① 确定性 hash(text) 嵌入', () => {
  it('同文本两次嵌入逐元素相等（可复现）', () => {
    expect(hashEmbedding(TARGET)).toEqual(hashEmbedding(TARGET));
  });

  it('2560 维、L2 归一化（余弦与点积同口径）', () => {
    const vector = hashEmbedding(TARGET);
    expect(vector).toHaveLength(2560);
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 10);
  });

  it('共享短语的相似度 > 无关文本，且 2 字查询能命中', () => {
    const target = hashEmbedding(TARGET);
    expect(cosineSimilarity(hashEmbedding(SAME), target)).toBeGreaterThan(
      cosineSimilarity(hashEmbedding(OTHER), target),
    );
    expect(hashSimilarity('沈砚', TARGET)).toBeGreaterThan(0);
    expect(hashSimilarity('沈砚', TARGET)).toBeGreaterThan(hashSimilarity('沈砚', OTHER));
  });

  it('空文本仍有单位向量（不会得到全零的非法向量）', () => {
    const vector = hashEmbedding('');
    expect(vector.some((value) => value !== 0)).toBe(true);
  });

  it('provider 接口：批内顺序与 tokens 估算', async () => {
    const provider = createHashEmbeddingProvider();
    const result = await provider.embed(['甲', '乙', '甲']);
    expect(provider.dim).toBe(2560);
    expect(result.vectors).toHaveLength(3);
    expect(result.vectors[0]).toEqual(result.vectors[2]);
    expect(result.tokensIn).toBeGreaterThan(0);
  });
});

describe('② OpenAI 兼容 /embeddings', () => {
  function providerWith(scripted: ScriptedFetch, batchSize = 32) {
    return createOpenAiCompatibleEmbeddingProvider({
      baseUrl: 'https://api.example.com/v1/',
      apiKey: 'sk-test',
      model: 'embed-test',
      dim: 4,
      batchSize,
      fetchStub: scripted,
      timeoutMs: 2_000,
    });
  }

  it('分批请求、按 index 还原顺序（不能相信返回顺序）', async () => {
    const scripted = new ScriptedFetch()
      .pushJson({
        data: [
          { index: 1, embedding: [0, 1, 0, 0] },
          { index: 0, embedding: [1, 0, 0, 0] },
        ],
        usage: { prompt_tokens: 5 },
      })
      .pushJson({
        data: [{ index: 0, embedding: [0, 0, 1, 0] }],
        usage: { prompt_tokens: 3 },
      });

    const result = await providerWith(scripted, 2).embed(['a', 'b', 'c']);
    expect(scripted.calls()).toBe(2);
    expect(result.vectors).toEqual([
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 0, 1, 0],
    ]);
    expect(result.tokensIn).toBe(8);
  });

  it('维度不符 → E_EMBEDDING_DIM（不把错维度向量交给落库）', async () => {
    const scripted = new ScriptedFetch().pushJson({
      data: [{ index: 0, embedding: vectorOfLength(3) }],
    });
    await expect(providerWith(scripted).embed(['a'])).rejects.toMatchObject({
      name: 'EmbeddingError',
      code: 'E_EMBEDDING_DIM',
    });
  });

  it('401 → E_KEY_INVALID；429 → E_RATE_LIMIT（复用网关映射）', async () => {
    await expect(
      providerWith(new ScriptedFetch().pushJson({ error: 'bad key' }, 401)).embed(['a']),
    ).rejects.toMatchObject({ code: 'E_KEY_INVALID', httpStatus: 400 });
    await expect(
      providerWith(new ScriptedFetch().pushRateLimit()).embed(['a']),
    ).rejects.toMatchObject({ code: 'E_RATE_LIMIT', httpStatus: 429 });
  });

  it('Key 为空就不发 authorization 头（本机 Ollama/TEI），有 Key 才带 Bearer', async () => {
    const headers: Array<Record<string, string>> = [];
    const capture: FetchStub = {
      async fetch(_input, init) {
        headers.push(Object.fromEntries(new Headers(init?.headers).entries()));
        return new Response(
          JSON.stringify({ data: [{ index: 0, embedding: vectorOfLength(4) }], usage: { prompt_tokens: 1 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    };
    const provider = (apiKey: string) =>
      createOpenAiCompatibleEmbeddingProvider({
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey,
        model: 'qwen3-embedding:4b',
        dim: 4,
        fetchStub: capture,
      });
    await provider('').embed(['甲']);
    await provider('sk-remote').embed(['甲']);
    expect(headers[0]).not.toHaveProperty('authorization');
    expect(headers[1]?.['authorization']).toBe('Bearer sk-remote');
  });

  it('空输入不发请求', async () => {
    const scripted = new ScriptedFetch();
    const result = await providerWith(scripted).embed([]);
    expect(result.vectors).toEqual([]);
    expect(scripted.calls()).toBe(0);
  });
});

describe('③ 配置装配守卫', () => {
  const base: ModelConfigRecord = {
    id: 'cfg-1',
    mode: 'byok',
    provider: 'openai-compatible',
    kind: 'embedding',
    modelName: 'text-embedding-3-small',
    baseUrl: 'https://api.example.com/v1',
    keyLast4: '1234',
    capabilities: { embedding_dim: 1024 },
    status: 'verified',
    priority: 1,
  };

  it('embedding 配置 → provider 维度来自 capabilities', () => {
    const provider = createEmbeddingProviderFromConfig(base, 'sk-test');
    expect(provider.dim).toBe(1024);
    expect(provider.model).toBe('text-embedding-3-small');
  });

  it('provider 带上配置行 id：向量行才有来源可查（换模型的守卫靠它）', () => {
    expect(createEmbeddingProviderFromConfig(base, 'sk-test').modelId).toBe('cfg-1');
    expect(
      createOpenAiCompatibleEmbeddingProvider({
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk',
        model: 'm',
        dim: 4,
      }).modelId ?? null,
    ).toBeNull();
  });

  it('kind=chat → E_EMBEDDING_MISSING', () => {
    expect(() =>
      createEmbeddingProviderFromConfig({ ...base, kind: 'chat' }, 'sk-test'),
    ).toThrowError(/kind=chat/);
  });

  it('缺 baseUrl → E_EMBEDDING_MISSING；空 Key 合法（本机 Ollama/TEI 无鉴权）', () => {
    expect(() => createEmbeddingProviderFromConfig({ ...base, baseUrl: null }, 'sk-test')).toThrowError(
      /baseUrl/,
    );
    expect(() => createEmbeddingProviderFromConfig(base, '  ')).not.toThrow();
  });
});
