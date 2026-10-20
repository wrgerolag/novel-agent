/**
 * 错误码与错误映射（§9.2 节选；S1-INF-02 只落地启动/降级相关）。
 *
 * E_DB_UNAVAILABLE（EX-22）：503 + retryAfter(秒) + detail.cause
 * （connect_failed / pool_exhausted / admin_shutdown）。
 * E_REDIS_DEGRADED **不是错误**（EX-23：绝不因 Redis 不可用拒绝任何请求），
 * 只作为 /doctor 状态与 SSE warning 帧存在。
 */
'use strict';

import type { DbFailCause } from '@novel/storage';

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    retryAfter?: number;
    detail?: Record<string, unknown>;
  };
}

/** EX-22：数据库不可用（只读期/持续不可用）。 */
export function dbUnavailableError(
  cause: DbFailCause,
  options: { retryAfter?: number; message?: string } = {},
): ApiErrorBody & { statusCode: 503 } {
  const retryAfter = options.retryAfter ?? 2;
  return {
    statusCode: 503,
    error: {
      code: 'E_DB_UNAVAILABLE',
      message:
        options.message ??
        '数据库未连接：请确认 PostgreSQL 服务已启动，稍后自动重试',
      retryAfter,
      detail: { cause },
    },
  };
}
