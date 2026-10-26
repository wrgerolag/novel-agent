/**
 * 嵌入提供方装配（PRD FR-13「对话/嵌入分开配置」的运行侧落地）。
 *
 * 单列一条守卫：`chunk_vec.embedding` 是 `halfvec(2560)` 且带 `CHECK (dim = 2560)`。
 * 维度不符必须在**装配时**挡掉——等到批量嵌入写库才炸，整本参考书的 API 费用已经花完了。
 * 挡不掉时返回 null（检索走词法+实体降级），而不是硬试。
 */
'use strict';

import {
  createEmbeddingProviderFromConfig,
  VECTOR_COLUMN_DIM,
  type EmbeddingProvider,
} from '@novel/ai-engine';
import type { KeyVault, RepositorySet } from '@novel/storage';
import {
  EMBEDDING_TIMEOUT_MAX_MS,
  EMBEDDING_TIMEOUT_MIN_MS,
  defaultEmbeddingTimeoutMs,
} from '@novel/shared-types';

import { resolveEmbeddingModel } from './resolver';

/**
 * 与迁移 `0023_embedding_halfvec_2560.sql` 同口径（来源是 ai-engine 的单一常量，
 * 避免「列类型改了、守卫忘了改」的静默漂移）。
 */
export { VECTOR_COLUMN_DIM };

export interface EmbeddingFactoryOptions {
  readonly preferredMode?: 'byok' | 'platform';
  readonly platformKeys?: Readonly<Record<string, string>>;
  /** 维度不符/装配失败的留痕口（不抛错，由调用方决定是否记 degraded）。 */
  readonly onWarn?: (message: string) => void;
}

/** 配置声明的嵌入维度；缺省按列维度（与 `from-config` 的 `dimFromCapabilities` 同口径）。 */
function declaredDim(config: { capabilities?: Record<string, unknown> | null }): number {
  const raw = config.capabilities?.embedding_dim ?? config.capabilities?.dim;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return VECTOR_COLUMN_DIM;
  return raw;
}

/**
 * 单次嵌入请求的超时：`model_configs.capabilities_json.timeout_ms`，与 rerank/chat 同约定。
 *
 * 为什么不能写死 60s：本机跑本地嵌入时一批 32 条（每块 500 字）实测就要 60–120s，
 * 60s 到点就 abort，整本书卡在「解析完成但向量生成失败」。填非法值一律回落到
 * 「本地 5 分钟 / 远端 1 分钟」，不让一条脏配置把超时变成 0（= 立即失败）。
 */
export function embeddingTimeoutMs(
  capabilities?: Record<string, unknown> | null,
  baseUrl = '',
): number {
  const raw = capabilities?.timeout_ms;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < EMBEDDING_TIMEOUT_MIN_MS) {
    return defaultEmbeddingTimeoutMs(baseUrl);
  }
  return Math.min(raw, EMBEDDING_TIMEOUT_MAX_MS);
}

export async function resolveEmbeddingProvider(
  repos: RepositorySet | null,
  vault: KeyVault | null,
  options: EmbeddingFactoryOptions = {},
): Promise<EmbeddingProvider | null> {
  if (repos === null) return null;
  const resolved = await resolveEmbeddingModel(repos, vault, {
    ...(options.preferredMode === undefined ? {} : { preferredMode: options.preferredMode }),
    ...(options.platformKeys === undefined ? {} : { platformKeys: options.platformKeys }),
  }).catch(() => null);
  if (resolved === null) return null;

  const dim = declaredDim(resolved.config);
  if (dim !== VECTOR_COLUMN_DIM) {
    options.onWarn?.(
      `嵌入模型 ${resolved.config.modelName} 维度 ${String(dim)} ≠ 库内 ${String(VECTOR_COLUMN_DIM)}，本次按降级处理（不写向量）`,
    );
    return null;
  }

  try {
    return createEmbeddingProviderFromConfig(resolved.config, resolved.apiKey, {
      timeoutMs: embeddingTimeoutMs(resolved.config.capabilities, resolved.config.baseUrl ?? ''),
    });
  } catch (error) {
    options.onWarn?.(`嵌入装配失败：${(error as Error).message}`);
    return null;
  }
}
