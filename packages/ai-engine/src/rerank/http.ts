/**
 * 重排提供方（召回链路的第三层：召回 50 → 重排 → top-12）。
 *
 * 为什么单列一层而不是塞进 `EmbeddingProvider`：重排是 cross-encoder，输入是
 * `(query, document)` 对、输出是**分数**，与「把文本映射成向量」没有任何共同语义。
 * 混在一起会让「换嵌入模型」变成「换掉整条召回链路」。
 *
 * 协议：TEI / Cohere / Jina / 硅基流动提供 `POST {baseUrl}/rerank`，百炼的 OpenAI 兼容重排
 * 是复数 `{baseUrl}/reranks`，请求体都是平铺的 `query/documents/top_n`，只是响应壳不同，
 * 这里统一成 `RerankCandidate[]`（`index` 指向输入 documents 的下标）。
 */
'use strict';

import { badCharMessage, findBadChar } from '../gateway/ascii-guard';

export interface RerankCandidate {
  /** 输入 `documents` 的下标（不是 chunk id——调用方自己映射回去）。 */
  readonly index: number;
  /** 相关性分数，越大越相关；不同模型之间不可比。 */
  readonly score: number;
}

export interface RerankInput {
  readonly query: string;
  readonly documents: readonly string[];
  /** 只取前 N 条（服务端可能不支持，实现了就少传点响应体）。 */
  readonly topN?: number;
}

export interface RerankProvider {
  readonly name: string;
  readonly model: string;
  rerank(input: RerankInput): Promise<readonly RerankCandidate[]>;
}

export interface HttpRerankOptions {
  /** 服务根地址，如 `http://127.0.0.1:8080`；也可直接写 `.../rerank`。 */
  readonly baseUrl: string;
  readonly model?: string;
  readonly apiKey?: string | null;
  readonly provider?: string;
  /** 默认 15s：CPU 上 50 条 × 0.6B 大约 10–20s，比 chat 的超时更宽。 */
  readonly timeoutMs?: number;
  /** 测试注入点（默认用全局 fetch）。 */
  readonly fetchImpl?: typeof fetch;
}

export class RerankError extends Error {
  readonly code: 'E_RERANK_TIMEOUT' | 'E_RERANK_FAILED' | 'E_RERANK_EMPTY';
  readonly status?: number;

  constructor(
    code: 'E_RERANK_TIMEOUT' | 'E_RERANK_FAILED' | 'E_RERANK_EMPTY',
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = 'RerankError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/**
 * `http://x:8080` → `http://x:8080/rerank`；已带 `/rerank` 或 `/reranks` 则原样用。
 *
 * 复数不是笔误：百炼的 OpenAI 兼容重排在 `/compatible-api/v1/reranks`，
 * 而 TEI/Cohere/硅基流动都是单数 `/rerank`。只认单数时，填百炼地址会被拼成
 * `/reranks/rerank` → 404 → 走「重排失败静默回落 RRF」那条路，表现是"重排好像没生效"。
 */
export function rerankEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, '');
  return /\/reranks?$/u.test(trimmed) ? trimmed : `${trimmed}/rerank`;
}

/** 兼容 TEI（数组）/ Cohere、Jina（`{results}`）/ 部分网关（`{data}`）三种响应壳。 */
export function parseRerankResponse(payload: unknown): RerankCandidate[] {
  const asCandidate = (raw: unknown): RerankCandidate | null => {
    if (typeof raw !== 'object' || raw === null) return null;
    const item = raw as Record<string, unknown>;
    const index = Number(item.index);
    const score = Number(item.score ?? item.relevance_score);
    if (!Number.isInteger(index) || index < 0 || !Number.isFinite(score)) return null;
    return { index, score };
  };

  let list: unknown[] = [];
  if (Array.isArray(payload)) {
    list = payload;
  } else if (typeof payload === 'object' && payload !== null) {
    const record = payload as Record<string, unknown>;
    const nested = record.results ?? record.data;
    if (Array.isArray(nested)) list = nested;
  }

  const out: RerankCandidate[] = [];
  for (const raw of list) {
    const candidate = asCandidate(raw);
    if (candidate !== null) out.push(candidate);
  }
  // 统一按分数降序：有的服务返回顺序即分数序，有的不保证，排序让调用方不必再判断
  return out.sort((a, b) => b.score - a.score);
}

export function createHttpRerankProvider(options: HttpRerankOptions): RerankProvider {
  const endpoint = rerankEndpoint(options.baseUrl);
  const model = options.model?.trim() ?? '';
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiKey = options.apiKey?.trim() ?? '';

  return {
    name: options.provider ?? 'http-rerank',
    model,
    async rerank(input) {
      if (input.documents.length === 0) return [];
      // Key / baseUrl 混进全角标点时，Node 设 header 那一刻抛 ByteString TypeError，
      // 表现成「重排失败静默回落 RRF」，根因就被埋了（见 gateway/ascii-guard.ts）。
      const badKey = findBadChar(apiKey);
      if (badKey !== null) throw new RerankError('E_RERANK_FAILED', badCharMessage('Key', badKey));
      const badUrl = findBadChar(endpoint);
      if (badUrl !== null) throw new RerankError('E_RERANK_FAILED', badCharMessage('baseUrl', badUrl));
      const body: Record<string, unknown> = {
        query: input.query,
        documents: [...input.documents],
      };
      if (model !== '') body.model = model;
      if (input.topN !== undefined) body.top_n = input.topN;

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey !== '') headers.Authorization = `Bearer ${apiKey}`;

      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const name = (error as { name?: string } | null)?.name;
        if (name === 'TimeoutError' || name === 'AbortError') {
          throw new RerankError(
            'E_RERANK_TIMEOUT',
            `重排超时（${String(timeoutMs)}ms，${String(input.documents.length)} 条候选）`,
          );
        }
        throw new RerankError('E_RERANK_FAILED', `重排请求失败：${(error as Error).message}`);
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new RerankError(
          'E_RERANK_FAILED',
          `重排服务返回 ${String(response.status)}：${text.slice(0, 200)}`,
          response.status,
        );
      }

      const payload = await response.json().catch(() => null);
      const candidates = parseRerankResponse(payload).filter(
        (candidate) => candidate.index < input.documents.length,
      );
      if (candidates.length === 0) {
        throw new RerankError('E_RERANK_EMPTY', '重排服务没有返回任何有效分数');
      }
      return candidates;
    },
  };
}
