/**
 * 检索错误（ADR-05 v1.4 的「不允许静默降级」）。
 *
 * - `E_RETRIEVAL_SHORTFALL`（§6.2，500）：带 work 过滤的 HNSW 返回不足 k 条，
 *   而同 scope 内本应有 ≥k 条。它等价于「`iterative_scan` 没生效」的可观测信号；
 * - `E_RETRIEVAL_GUC`：GUC 设置或自证失败（环境不支持 / LOAD 失败），必须显式失败；
 * - `E_VECTOR_DIM_MISMATCH`：嵌入维度与 `schema_meta.vector_dim` / 列类型不一致；
 * - `E_EMBEDDING_MISSING`：调用方要求向量检索但没给查询向量（§6.2，409）。
 */
'use strict';

export type RetrievalErrorCode =
  | 'E_RETRIEVAL_SHORTFALL'
  | 'E_RETRIEVAL_GUC'
  | 'E_VECTOR_DIM_MISMATCH'
  | 'E_EMBEDDING_MISSING';

export interface RetrievalErrorDetail {
  readonly requestedK?: number;
  readonly returnedN?: number;
  readonly scopeRows?: number;
  readonly hints?: readonly string[];
  readonly [key: string]: unknown;
}

export class RetrievalError extends Error {
  readonly code: RetrievalErrorCode;
  readonly httpStatus: number;
  readonly detail: RetrievalErrorDetail;

  constructor(code: RetrievalErrorCode, message: string, detail: RetrievalErrorDetail = {}) {
    super(message);
    this.name = 'RetrievalError';
    this.code = code;
    this.httpStatus =
      code === 'E_EMBEDDING_MISSING'
        ? 409
        : code === 'E_VECTOR_DIM_MISMATCH'
          ? 422
          : code === 'E_RETRIEVAL_SHORTFALL'
            ? 500
            : 500;
    this.detail = detail;
  }
}
