/**
 * 嵌入侧错误。
 *
 * 上游 HTTP 错误沿用 `ModelGatewayError`（401/429/超时/5xx 的映射只允许有一份），
 * 这里只收「配置/维度」两类本地错误：
 * - `E_EMBEDDING_MISSING`（§6.2，409）：未配置嵌入模型 → 检索降级；
 * - `E_EMBEDDING_DIM`：提供者输出维度与库/配置不一致 → 立即失败，不写脏向量。
 */
'use strict';

export type EmbeddingErrorCode = 'E_EMBEDDING_MISSING' | 'E_EMBEDDING_DIM';

export class EmbeddingError extends Error {
  readonly code: EmbeddingErrorCode;
  readonly httpStatus: number;
  readonly detail: Record<string, unknown>;

  constructor(code: EmbeddingErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'EmbeddingError';
    this.code = code;
    this.httpStatus = code === 'E_EMBEDDING_MISSING' ? 409 : 422;
    this.detail = detail;
  }
}
