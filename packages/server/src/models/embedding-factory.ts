/**
 * 嵌入提供方装配（PRD FR-13「对话/嵌入分开配置」的运行侧落地）。
 *
 * 单列一条守卫：`chunk_vec.embedding` 是 `vector(1024)` 且带 `CHECK (dim = 1024)`。
 * 维度不符必须在**装配时**挡掉——等到批量嵌入写库才炸，整本参考书的 API 费用已经花完了。
 * 挡不掉时返回 null（检索走词法+实体降级），而不是硬试。
 */
'use strict';

import {
  createEmbeddingProviderFromConfig,
  type EmbeddingProvider,
} from '@novel/ai-engine';
import type { KeyVault, RepositorySet } from '@novel/storage';

import { resolveEmbeddingModel } from './resolver';

/** 与 `0001_schema_v1.sql` 的 `chunk_vec.embedding vector(1024)` 同口径。 */
export const VECTOR_COLUMN_DIM = 1024;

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
    return createEmbeddingProviderFromConfig(resolved.config, resolved.apiKey);
  } catch (error) {
    options.onWarn?.(`嵌入装配失败：${(error as Error).message}`);
    return null;
  }
}
