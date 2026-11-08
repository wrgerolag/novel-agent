/**
 * 网关错误与映射（S1-AI-01 验收②：401 / 429 / 超时 必须映射成三个明确错误码）。
 *
 * 为什么不用裸 Error：路由层要按码决定 HTTP 状态与「能不能重试」，
 * 字符串匹配 message 是最容易在重构中静默失效的写法（与仓储层同一条纪律）。
 */
'use strict';

export type ModelErrorCode =
  | 'E_KEY_INVALID'
  | 'E_RATE_LIMIT'
  | 'E_MODEL_TIMEOUT'
  | 'E_UPSTREAM'
  | 'E_STREAM_TRUNCATED'
  /**
   * 模型连上、流也走完了，但正文一个都没有（本机思考型模型的典型失效形态：
   * 思维全进 `reasoning_content`，而网关只取 `delta.content`）。
   * 可重试：换下一个候选模型或下一 attempt 常能出正文；三次都空才让章节失败。
   */
  | 'E_EMPTY_BODY';

export interface ModelErrorOptions {
  /** 上游 HTTP 状态（无则 undefined）。 */
  readonly providerStatus?: number;
  /** 建议重试延迟（429 的 Retry-After）。 */
  readonly retryAfterMs?: number;
  /** 流中断时已收到的部分文本（S2 断点续写要用，不丢用户已看到的字）。 */
  readonly partialText?: string;
  readonly cause?: unknown;
}

/** 网关统一错误（码 → HTTP 状态在 `httpStatus` 上给路由层直接用）。 */
export class ModelGatewayError extends Error {
  readonly code: ModelErrorCode;
  readonly httpStatus: number;
  readonly providerStatus?: number;
  readonly retryAfterMs?: number;
  readonly partialText: string;

  constructor(code: ModelErrorCode, message: string, options: ModelErrorOptions = {}) {
    super(message);
    this.name = 'ModelGatewayError';
    this.code = code;
    this.httpStatus = HTTP_STATUS_BY_CODE[code];
    if (options.providerStatus !== undefined) this.providerStatus = options.providerStatus;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    this.partialText = options.partialText ?? '';
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }

  /** 是否值得重试（429 与超时可重试；Key 无效重试无意义；空正文可重试——换候选模型常能出字）。 */
  get retryable(): boolean {
    return (
      this.code === 'E_RATE_LIMIT' ||
      this.code === 'E_MODEL_TIMEOUT' ||
      this.code === 'E_UPSTREAM' ||
      this.code === 'E_EMPTY_BODY'
    );
  }
}

/** 错误码 → 我方 HTTP 状态（§6.1 口径：Key 无效 400、限流 429、超时 504、上游 502）。 */
const HTTP_STATUS_BY_CODE: Readonly<Record<ModelErrorCode, number>> = {
  E_KEY_INVALID: 400,
  E_RATE_LIMIT: 429,
  E_MODEL_TIMEOUT: 504,
  E_UPSTREAM: 502,
  E_STREAM_TRUNCATED: 502,
  E_EMPTY_BODY: 502,
};

/** 解析 Retry-After（秒或 HTTP 日期；只支持秒，够用且无歧义）。 */
export function parseRetryAfterMs(headers: { get(name: string): string | null }): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null) return undefined;
  const seconds = Number.parseInt(raw, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

/** 上游 HTTP 状态 → 我方错误码（验收②的三条映射在这里定死）。 */
export function errorForStatus(
  status: number,
  bodyText: string,
  headers?: { get(name: string): string | null },
): ModelGatewayError {
  const detail = bodyText.slice(0, 300);
  if (status === 401 || status === 403) {
    return new ModelGatewayError('E_KEY_INVALID', `模型 Key 无效或无权限（HTTP ${String(status)}）：${detail}`, {
      providerStatus: status,
    });
  }
  if (status === 429) {
    const retryAfterMs = headers === undefined ? undefined : parseRetryAfterMs(headers);
    return new ModelGatewayError(
      'E_RATE_LIMIT',
      `模型服务限流（HTTP 429）${retryAfterMs === undefined ? '' : `，建议 ${String(retryAfterMs)}ms 后重试`}：${detail}`,
      {
        providerStatus: status,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      },
    );
  }
  if (status === 408 || status === 504) {
    return new ModelGatewayError('E_MODEL_TIMEOUT', `模型服务超时（HTTP ${String(status)}）：${detail}`, {
      providerStatus: status,
    });
  }
  return new ModelGatewayError('E_UPSTREAM', `模型服务异常（HTTP ${String(status)}）：${detail}`, {
    providerStatus: status,
  });
}

/**
 * fetch 抛错 → 错误码。
 *
 * 判据：`AbortError`/超时文案 → `E_MODEL_TIMEOUT`；其余网络错误（DNS/ECONNREFUSED）→ `E_UPSTREAM`。
 * 不把「连不上」误报成超时——两者的处置不同（一个等，一个排查配置）。
 */
export function classifyFetchFailure(error: unknown): ModelGatewayError {
  if (error instanceof ModelGatewayError) return error;
  const name = (error as { name?: string } | null)?.name ?? '';
  const message = (error as Error | null)?.message ?? String(error);
  // 兜底：配置里混了非 ASCII（全角冒号等）时，Node 在设 header / 解析 URL 阶段就抛 TypeError，
  // 一个字都没发出去。别把它说成「服务不可达」，否则排查会一路往网络上跑。
  // 精确到「第几个字符」的报错在 `ascii-guard.ts`，这里只保证文案不误导。
  if (/ByteString|Failed to parse URL|invalid header/i.test(message)) {
    return new ModelGatewayError('E_UPSTREAM', `模型请求的地址或请求头含非法字符（不是网络问题）：${message}`, {
      cause: error,
    });
  }
  if (name === 'AbortError' || /timeout|timed out|超时|aborted/i.test(message)) {
    return new ModelGatewayError('E_MODEL_TIMEOUT', `模型调用超时：${message}`, { cause: error });
  }
  return new ModelGatewayError('E_UPSTREAM', `模型服务不可达：${message}`, { cause: error });
}
