/**
 * 嵌入提供者契约（ADR-06 / S1-AI-03）。
 *
 * 与 ChatGateway 同一条纪律：**只做一次调用**，不管重试、不管路由、不读库。
 * `dim` 是配置的一部分——`halfvec(2560)` 列把维度固定进了类型，混维度的向量
 * 不是「排序差一点」，而是不可用（见 ADR-05「维度可配置」）。
 */
'use strict';

export interface EmbeddingResult {
  readonly vectors: readonly (readonly number[])[];
  readonly tokensIn: number;
  readonly model: string;
  readonly durationMs: number;
}

export interface EmbeddingProvider {
  readonly provider: string;
  readonly model: string;
  /** 输出维度（必须等于 schema_meta.vector_dim，落库前会三向校验）。 */
  readonly dim: number;
  /** 顺序与入参一一对应；空输入返回空数组。 */
  embed(texts: readonly string[]): Promise<EmbeddingResult>;
}
