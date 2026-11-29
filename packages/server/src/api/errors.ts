/**
 * API v1 错误语义（架构 §6.1/§6.2）。
 *
 * 与旧路由（/doctor、/ops/reconcile）分离：旧路由保留原响应形状保证兼容，
 * /api/v1 统一 `{code, data, message, requestId}`（错误时 data=null）。
 */
'use strict';

import { DiskFullError, RowVersionConflictError, StateConflictError } from '@novel/storage';

export interface ApiSuccess<T> {
  readonly code: 0;
  readonly data: T;
  readonly message: '';
  readonly requestId: string;
}

export interface ApiFailure {
  readonly code: string;
  readonly data: null;
  readonly message: string;
  readonly detail?: Record<string, unknown>;
  readonly retryAfter?: number;
  readonly requestId: string;
}

export class ApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
    readonly detail?: Record<string, unknown>,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function validationError(message: string, detail?: Record<string, unknown>): ApiError {
  return new ApiError(400, 'E_VALIDATION', message, detail);
}

export function notFoundError(message: string, detail?: Record<string, unknown>): ApiError {
  return new ApiError(404, 'E_NOT_FOUND', message, detail);
}

export function limitError(message: string, detail?: Record<string, unknown>): ApiError {
  return new ApiError(422, 'E_LIMIT_EXCEEDED', message, detail);
}

export function modelError(code: string, message: string, status = 502): ApiError {
  return new ApiError(status, code, message);
}

export function success<T>(data: T, requestId: string): ApiSuccess<T> {
  return { code: 0, data, message: '', requestId };
}

/** 把领域异常收敛成 §6.2 的错误体（未知异常一律 E_INTERNAL，不泄露 SQL）。 */
export function toApiError(error: unknown): {
  status: number;
  body: Omit<ApiFailure, 'requestId'>;
} {
  if (error instanceof ApiError) {
    return {
      status: error.httpStatus,
      body: {
        code: error.code,
        data: null,
        message: error.message,
        ...(error.detail === undefined ? {} : { detail: error.detail }),
        ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
      },
    };
  }
  if (error instanceof RowVersionConflictError) {
    return {
      status: 409,
      body: {
        code: 'E_STATE_CONFLICT',
        data: null,
        message: error.message,
        detail: { entity: error.entity, expectedRowVersion: error.expectedRowVersion },
      },
    };
  }
  if (error instanceof StateConflictError) {
    return {
      status: 409,
      body: {
        code: error.code,
        data: null,
        message: error.message,
        detail: { entity: error.entity },
      },
    };
  }
  if (error instanceof DiskFullError) {
    return {
      status: 507,
      body: {
        code: 'E_DISK_FULL',
        data: null,
        message: error.message,
        detail: { requiredBytes: error.requiredBytes, freeBytes: error.freeBytes },
      },
    };
  }
  const candidate = error as {
    code?: unknown;
    httpStatus?: unknown;
    statusCode?: unknown;
    details?: unknown;
    message?: unknown;
  };
  const code = typeof candidate.code === 'string' ? candidate.code : null;
  const message =
    typeof candidate.message === 'string' && candidate.message !== ''
      ? candidate.message
      : '服务内部错误';
  if (code !== null) {
    const mapped = mapKnownCode(code);
    if (mapped !== null) {
      return {
        status: mapped.status,
        body: {
          code: mapped.code,
          data: null,
          message,
          ...(candidate.details === undefined
            ? {}
            : { detail: { detail: candidate.details } }),
        },
      };
    }
  }
  const status =
    typeof candidate.statusCode === 'number'
      ? candidate.statusCode
      : typeof candidate.httpStatus === 'number'
        ? candidate.httpStatus
        : 500;
  if (status >= 400 && status < 500) {
    return {
      status,
      body: { code: 'E_VALIDATION', data: null, message },
    };
  }
  return { status: 500, body: { code: 'E_INTERNAL', data: null, message: '服务内部错误' } };
}

function mapKnownCode(code: string): { status: number; code: string } | null {
  switch (code) {
    case 'E_REF_FORMAT_UNKNOWN':
    case 'E_REF_ZIP_INVALID':
    case 'E_UNSUPPORTED_FORMAT':
      return { status: 415, code: 'E_UNSUPPORTED_FORMAT' };
    case 'E_REF_TOO_LARGE':
      return { status: 422, code: 'E_LIMIT_EXCEEDED' };
    case 'E_REF_EMPTY':
    case 'E_REF_ENCODING':
    case 'E_REF_MISSING_PART':
    case 'E_REF_IO':
    case 'E_REF_PARSE_FAILED':
      return { status: 422, code: 'E_REF_PARSE_FAILED' };
    case 'E_KEY_INVALID':
    case 'E_KEY_MISSING':
      return { status: 409, code };
    case 'E_RATE_LIMIT':
      return { status: 429, code: 'E_RATE_LIMIT' };
    case 'E_MODEL_TIMEOUT':
      return { status: 504, code: 'E_MODEL_TIMEOUT' };
    case 'E_MODEL_REFUSED':
      return { status: 422, code: 'E_MODEL_REFUSED' };
    case 'E_MODEL_5XX':
    case 'E_STREAM_TRUNCATED':
    case 'E_EMPTY_BODY':
    case 'E_UPSTREAM':
      return { status: 502, code: 'E_MODEL_5XX' };
    case 'E_BUDGET_EXCEEDED':
      return { status: 409, code: 'E_BUDGET_EXCEEDED' };
    case 'E_EMBEDDING_MISSING':
      return { status: 409, code: 'E_EMBEDDING_MISSING' };
    case 'E_CONTEXT_OVERFLOW':
      return { status: 413, code: 'E_CONTEXT_OVERFLOW' };
    case 'E_EXFIL_UNACKED':
      return { status: 409, code: 'E_EXFIL_UNACKED' };
    // P1-3：模型 JSON 输出不完整/非法（多因本机小模型 max_tokens 截断或格式不稳）。
    // 统一映射成 422 E_JSON_TRUNCATED 友好提示，避免兜底成「服务内部错误」掩盖真因。
    case 'E_JSON_TRUNCATED':
    case 'E_JSON_MISSING':
    case 'E_JSON_INVALID':
    case 'E_JSON_SHAPE':
      return { status: 422, code: 'E_JSON_TRUNCATED' };
    default:
      return null;
  }
}
