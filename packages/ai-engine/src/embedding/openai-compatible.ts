/**
 * OpenAI 兼容的 `/embeddings`（DeepSeek/Qwen/任意兼容端点，含无鉴权的本机服务）。
 *
 * 与 ChatGateway 共用三件事：fetch seam（0 真实网络调用的可断言性）、
 * 超时 AbortController、HTTP 错误码映射。差异只有响应形状与「批次」。
 */
'use strict';

import { realFetchStub, seam, type FetchStub } from '@novel/storage';
import { assertAsciiConfig } from '../gateway/ascii-guard';
import { classifyFetchFailure, errorForStatus, ModelGatewayError } from '../gateway/errors';
import { EmbeddingError } from './errors';
import { HASH_EMBEDDING_DIM } from './hash';
import type { EmbeddingProvider, EmbeddingResult } from './types';

export interface OpenAiEmbeddingOptions {
  /** 形如 `https://api.deepseek.com/v1`（末尾斜杠会被去掉）。 */
  readonly baseUrl: string;
  /** 空字符串 = 本机服务无鉴权，此时不发 `authorization` 头。 */
  readonly apiKey: string;
  readonly model: string;
  readonly provider?: string;
  /** 该配置行 id；写进 `chunk_vec.model_id`，供换模型时判定向量是否可比。 */
  readonly modelId?: string | null;
  /** 输出维度；必须与 `halfvec(2560)` 一致（落库前还会三向校验）。 */
  readonly dim?: number;
  /** 单次请求的输入条数（默认 32；厂商上限通常 64–2048）。 */
  readonly batchSize?: number;
  readonly fetchStub?: FetchStub;
  readonly timeoutMs?: number;
}

interface EmbeddingApiItem {
  readonly embedding?: readonly number[];
  readonly index?: number;
}

interface EmbeddingApiResponse {
  readonly data?: readonly EmbeddingApiItem[];
  readonly usage?: { readonly prompt_tokens?: number; readonly total_tokens?: number };
  readonly model?: string;
}

export function createOpenAiCompatibleEmbeddingProvider(
  options: OpenAiEmbeddingOptions,
): EmbeddingProvider {
  const base = options.baseUrl.replace(/\/+$/, '');
  const url = `${base}/embeddings`;
  const dim = options.dim ?? HASH_EMBEDDING_DIM;
  const batchSize = options.batchSize ?? 32;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const fetchImpl = options.fetchStub ?? seam<FetchStub>('fetch', realFetchStub);

  return {
    provider: options.provider ?? 'openai-compatible',
    model: options.model,
    modelId: options.modelId ?? null,
    dim,

    async embed(texts: readonly string[]): Promise<EmbeddingResult> {
      const startedAt = Date.now();
      if (texts.length === 0) {
        return { vectors: [], tokensIn: 0, model: options.model, durationMs: 0 };
      }
      // 与 chat 网关同口径：Key / baseUrl 里的全角标点会在设 header 时炸成
      // ByteString TypeError，被兜成「不可达」，这里提前点名（见 gateway/ascii-guard.ts）。
      assertAsciiConfig('Key', options.apiKey);
      assertAsciiConfig('baseUrl', options.baseUrl, 'E_UPSTREAM');

      const vectors: number[][] = new Array<number[]>(texts.length);
      let tokensIn = 0;
      let responseModel = options.model;

      for (let offset = 0; offset < texts.length; offset += batchSize) {
        const batch = texts.slice(offset, offset + batchSize);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
          let response: Response;
          try {
            response = await fetchImpl.fetch(url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                // 无 Key 时整个头都不发：`Bearer `（空值）会被部分网关判成坏请求，
                // 而本机服务（Ollama / TEI）的语义就是不带鉴权。
                ...(options.apiKey.trim() === ''
                  ? {}
                  : { authorization: `Bearer ${options.apiKey}` }),
              },
              body: JSON.stringify({ model: options.model, input: batch }),
              signal: controller.signal,
            });
          } catch (error) {
            throw classifyFetchFailure(error);
          }

          if (!response.ok) {
            const bodyText = await response.text().catch(() => '');
            throw errorForStatus(response.status, bodyText, response.headers);
          }

          let payload: EmbeddingApiResponse;
          try {
            payload = (await response.json()) as EmbeddingApiResponse;
          } catch (error) {
            throw new ModelGatewayError('E_UPSTREAM', '嵌入服务返回了非 JSON 响应', { cause: error });
          }

          const data = payload.data;
          if (!Array.isArray(data) || data.length !== batch.length) {
            throw new EmbeddingError(
              'E_EMBEDDING_DIM',
              `嵌入响应条数不符：请求 ${String(batch.length)} 条，返回 ${String(data?.length ?? 0)} 条`,
              { requested: batch.length, returned: data?.length ?? 0 },
            );
          }

          for (let position = 0; position < data.length; position += 1) {
            const item = data[position];
            const targetIndex = item?.index ?? position;
            const vector = item?.embedding;
            if (targetIndex < 0 || targetIndex >= batch.length) {
              throw new EmbeddingError('E_EMBEDDING_DIM', `嵌入响应 index 越界：${String(targetIndex)}`);
            }
            if (!Array.isArray(vector) || vector.length !== dim) {
              throw new EmbeddingError(
                'E_EMBEDDING_DIM',
                `嵌入维度不符：配置 ${String(dim)}，返回 ${String(vector?.length ?? 0)}`,
                { expected: dim, actual: vector?.length ?? 0, model: options.model },
              );
            }
            vectors[offset + targetIndex] = [...vector];
          }

          tokensIn += payload.usage?.prompt_tokens ?? payload.usage?.total_tokens ?? 0;
          responseModel = payload.model ?? responseModel;
        } finally {
          clearTimeout(timer);
        }
      }

      for (let i = 0; i < vectors.length; i += 1) {
        if (vectors[i] === undefined) {
          throw new EmbeddingError('E_EMBEDDING_DIM', `嵌入响应缺少第 ${String(i)} 条向量`);
        }
      }

      return {
        vectors,
        tokensIn,
        model: responseModel,
        durationMs: Date.now() - startedAt,
      };
    },
  };
}
