import {
  RERANK_CANDIDATE_LIMIT_DEFAULT,
  RERANK_CANDIDATE_LIMIT_MAX,
  RERANK_CANDIDATE_LIMIT_MIN,
  RERANK_TIMEOUT_MAX_MS,
  RERANK_TIMEOUT_MIN_MS,
  RERANK_TIMEOUT_PER_CANDIDATE_MS,
} from '@novel/shared-types';

/**
 * 重排候选数的唯一口径。
 *
 * 候选数不是越大越好：CPU 上 50 条 × 0.6B 约 20s/查询，30 条约 12s。
 * 边界常量放在 `@novel/shared-types`，设置页校验与这里共用。
 */
export const DEFAULT_RERANK_CANDIDATE_LIMIT = RERANK_CANDIDATE_LIMIT_DEFAULT;
export const MIN_RERANK_CANDIDATE_LIMIT = RERANK_CANDIDATE_LIMIT_MIN;
export const MAX_RERANK_CANDIDATE_LIMIT = RERANK_CANDIDATE_LIMIT_MAX;

/**
 * 没显式配 `timeout_ms` 时的超时：按候选数给，避免默认 15s 把 50 条（约 20s）判成超时。
 * 显式配置始终优先（见 rerank-factory 的 `timeoutOf`）。
 */
export function rerankTimeoutMs(candidateLimit: number): number {
  return Math.min(
    RERANK_TIMEOUT_MAX_MS,
    Math.max(RERANK_TIMEOUT_MIN_MS, Math.round(candidateLimit * RERANK_TIMEOUT_PER_CANDIDATE_MS)),
  );
}

export function normalizeRerankCandidateLimit(raw: unknown): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value)) return DEFAULT_RERANK_CANDIDATE_LIMIT;
  return Math.min(
    MAX_RERANK_CANDIDATE_LIMIT,
    Math.max(MIN_RERANK_CANDIDATE_LIMIT, Math.round(value)),
  );
}
