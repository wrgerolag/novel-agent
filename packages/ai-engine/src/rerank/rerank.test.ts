/**
 * 重排提供方单测（不打网络：fetch 由用例注入）。
 *
 * 三条必须成立的性质：
 * ① 端点拼接幂等（`/rerank` 不重复拼）——写错会 404，而 404 在降级逻辑里会静默退化成无重排；
 * ② 三种响应壳都能解析，且**统一降序**（调用方不该关心服务实现是 TEI 还是 Cohere）；
 * ③ 任何异常都收敛成 `RerankError`（调用方据此降级，不把 500 抛进章节生成）。
 */
import { describe, expect, it } from 'vitest';

import {
  createHttpRerankProvider,
  parseRerankResponse,
  rerankEndpoint,
  RerankError,
} from './http';

const documents = ['第一段：归雁塔下的旧信', '第二段：码头上的雾', '第三段：铁锁与钥匙'];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('重排提供方', () => {
  it('端点拼接幂等：带不带 /rerank 都落到同一处', () => {
    expect(rerankEndpoint('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/rerank');
    expect(rerankEndpoint('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080/rerank');
    expect(rerankEndpoint('http://127.0.0.1:8080/rerank')).toBe('http://127.0.0.1:8080/rerank');
    expect(rerankEndpoint('https://api.example.com/v1')).toBe('https://api.example.com/v1/rerank');
  });

  it('复数端点原样保留（百炼 OpenAI 兼容是 /reranks，拼成 /reranks/rerank 会 404）', () => {
    expect(rerankEndpoint('https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks')).toBe(
      'https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks',
    );
    expect(rerankEndpoint('https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks/')).toBe(
      'https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-api/v1/reranks',
    );
    // 只认结尾这一段：路径里别的 reranks 字样不能被当成端点
    expect(rerankEndpoint('https://x.example/api/reranks/v1')).toBe('https://x.example/api/reranks/v1/rerank');
  });

  it('三种响应壳都能解析，且结果统一按分数降序', () => {
    // TEI：裸数组
    expect(parseRerankResponse([{ index: 0, score: 0.2 }, { index: 2, score: 0.9 }])).toEqual([
      { index: 2, score: 0.9 },
      { index: 0, score: 0.2 },
    ]);
    // Cohere / Jina：results + relevance_score
    expect(
      parseRerankResponse({ results: [{ index: 1, relevance_score: 0.7 }] }),
    ).toEqual([{ index: 1, score: 0.7 }]);
    // 网关：data + score
    expect(parseRerankResponse({ data: [{ index: 0, score: 0.5 }] })).toEqual([
      { index: 0, score: 0.5 },
    ]);
    // 非法项被丢弃，不会把 NaN 混进排序
    expect(
      parseRerankResponse({ results: [{ index: 0, score: 'x' }, { index: 1, score: 0.3 }] }),
    ).toEqual([{ index: 1, score: 0.3 }]);
    expect(parseRerankResponse(null)).toEqual([]);
  });

  it('请求体带 model/top_n，有 key 时加 Bearer；返回分数序', async () => {
    let captured: { url: string; init: RequestInit | undefined } | null = null;
    const provider = createHttpRerankProvider({
      baseUrl: 'http://127.0.0.1:8080',
      model: 'bge-reranker-v2-m3',
      apiKey: 'secret-key',
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        captured = { url: String(url), init };
        return jsonResponse([{ index: 2, score: 0.8 }, { index: 0, score: 0.1 }]);
      }) as typeof fetch,
    });

    const result = await provider.rerank({ query: '归雁塔', documents, topN: 2 });
    expect(result.map((item) => item.index)).toEqual([2, 0]);
    expect(captured).not.toBeNull();
    const { url, init } = captured as unknown as { url: string; init: RequestInit };
    expect(url).toBe('http://127.0.0.1:8080/rerank');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-key');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.query).toBe('归雁塔');
    expect(body.documents).toHaveLength(3);
    expect(body.top_n).toBe(2);
    expect(body.model).toBe('bge-reranker-v2-m3');
  });

  it('空候选不发请求', async () => {
    let called = 0;
    const provider = createHttpRerankProvider({
      baseUrl: 'http://127.0.0.1:8080',
      fetchImpl: (async () => {
        called += 1;
        return jsonResponse([]);
      }) as typeof fetch,
    });
    expect(await provider.rerank({ query: 'q', documents: [] })).toEqual([]);
    expect(called).toBe(0);
  });

  it('超时 / 非 2xx / 空结果都收敛成 RerankError（调用方据此降级）', async () => {
    const timeoutProvider = createHttpRerankProvider({
      baseUrl: 'http://127.0.0.1:8080',
      fetchImpl: (async () => {
        const error = new Error('aborted');
        error.name = 'TimeoutError';
        throw error;
      }) as typeof fetch,
    });
    await expect(timeoutProvider.rerank({ query: 'q', documents })).rejects.toMatchObject({
      code: 'E_RERANK_TIMEOUT',
    });

    const httpError = createHttpRerankProvider({
      baseUrl: 'http://127.0.0.1:8080',
      fetchImpl: (async () => new Response('boom', { status: 500 })) as typeof fetch,
    });
    await expect(httpError.rerank({ query: 'q', documents })).rejects.toMatchObject({
      code: 'E_RERANK_FAILED',
      status: 500,
    });

    const emptyProvider = createHttpRerankProvider({
      baseUrl: 'http://127.0.0.1:8080',
      fetchImpl: (async () => jsonResponse({ results: [] })) as typeof fetch,
    });
    await expect(emptyProvider.rerank({ query: 'q', documents })).rejects.toBeInstanceOf(
      RerankError,
    );
    await expect(emptyProvider.rerank({ query: 'q', documents })).rejects.toMatchObject({
      code: 'E_RERANK_EMPTY',
    });
  });

  it('index 越界的分数被丢弃（服务返回脏数据时不污染排序）', async () => {
    const provider = createHttpRerankProvider({
      baseUrl: 'http://127.0.0.1:8080',
      fetchImpl: (async () =>
        jsonResponse([
          { index: 9, score: 0.99 },
          { index: 1, score: 0.4 },
        ])) as typeof fetch,
    });
    const result = await provider.rerank({ query: 'q', documents });
    expect(result).toEqual([{ index: 1, score: 0.4 }]);
  });
});
