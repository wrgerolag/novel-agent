/**
 * 从 `model_configs` 行装配嵌入提供者（FR-13：对话/嵌入分开配置）。
 *
 * 守卫与 `gateway/from-config` 同口径：
 * - `kind` 必须是 `embedding`（chat 配置不能拿来算向量）；
 * - `baseUrl` 必填；**Key 可以为空**——Ollama / TEI 这类本机服务没有鉴权；
 * - 维度取 `capabilities_json.embedding_dim`（或 `dim`），缺省与列类型同口径（2560）。
 */
'use strict';

import type { ModelConfigRecord } from '@novel/storage';
import { EmbeddingError } from './errors';
import { HASH_EMBEDDING_DIM } from './hash';
import { createOpenAiCompatibleEmbeddingProvider } from './openai-compatible';
import type { EmbeddingProvider } from './types';

export interface FromEmbeddingConfigOptions {
  readonly timeoutMs?: number;
  readonly fetchStub?: Parameters<typeof createOpenAiCompatibleEmbeddingProvider>[0]['fetchStub'];
  /** 覆盖配置里的维度（测试用；生产以配置为准）。 */
  readonly dim?: number;
}

function dimFromCapabilities(config: ModelConfigRecord): number {
  const raw = config.capabilities?.embedding_dim ?? config.capabilities?.dim;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return HASH_EMBEDDING_DIM;
  return raw;
}

export function createEmbeddingProviderFromConfig(
  config: ModelConfigRecord,
  apiKey: string,
  options: FromEmbeddingConfigOptions = {},
): EmbeddingProvider {
  if (config.kind !== 'embedding') {
    throw new EmbeddingError(
      'E_EMBEDDING_MISSING',
      `模型配置 ${config.id} 的 kind=${config.kind}，不能用于嵌入（需要 kind=embedding）`,
      { configId: config.id, kind: config.kind },
    );
  }
  if (config.baseUrl === null || config.baseUrl.trim() === '') {
    throw new EmbeddingError('E_EMBEDDING_MISSING', `嵌入配置 ${config.id} 缺少 baseUrl`, {
      configId: config.id,
    });
  }
  // 空 Key 是合法状态，不抛错：Ollama / TEI 这类本机服务没有鉴权。
  // 需要 Key 的远端 provider 会在请求时以 401 回来，那时是准确信息；
  // 在这里拦成「必须填 Key」只会逼人给本机模型塞一个假 Key。
  return createOpenAiCompatibleEmbeddingProvider({
    baseUrl: config.baseUrl,
    apiKey,
    model: config.modelName,
    provider: config.provider,
    // 来源模型 id 随 provider 一起走，调用方不可能"忘了传"——向量行的可追溯性靠这一个字段
    modelId: config.id,
    dim: options.dim ?? dimFromCapabilities(config),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchStub === undefined ? {} : { fetchStub: options.fetchStub }),
  });
}
