/**
 * 故障切换网关（S2-AI-01；PRD EX-04 / FR-13.6）。
 *
 * 语义（验收口径，不要改）：
 * - 主模型遇到**可重试错误**（5xx/超时/限流/流中断）时，**最多尝试 3 次**（含首次）；
 * - 3 次仍失败 → 切到下一个候选（备用模型）第 1 次，成功即返回；
 *   因此「主模型 500 ×3 + 备用成功」在 `generation_attempts` 里是 **4 行**，`attempt_no` = 1..4；
 * - 不可重试错误（Key 无效 / 拒答）不重试，直接换下一个模型；
 * - **一旦已经向用户推过 token，就不再重试/切换**——否则前端会出现重复文本；
 *   此时抛原错误，由上层落恢复候选（PRD FR-16「不自动进草稿」）。
 *
 * 本模块只做「一次逻辑调用内」的尝试，**不写库**：attempt/switch 通过回调交给调用方，
 * 保持 ai-engine 不依赖 storage 的分层约定。
 */
'use strict';

import { ModelGatewayError, type ModelErrorCode } from './errors';
import type { ChatGateway, ChatRequest, ChatResult, ChunkHandler } from './types';

export interface FailoverCandidate {
  readonly gateway: ChatGateway;
  /** `model_configs.id`；无配置（FakeProvider）时为 null。 */
  readonly modelId: string | null;
  /** 展示名（写入事件/错误帧）。 */
  readonly modelName: string;
  readonly mode?: 'byok' | 'platform' | null;
}

export interface FailoverAttempt {
  /** 全局递增（跨模型），从 1 开始。 */
  readonly attemptNo: number;
  readonly modelId: string | null;
  readonly modelName: string;
  readonly ok: boolean;
  readonly errorCode: ModelErrorCode | null;
  readonly httpStatus: number | null;
  readonly startedAt: Date;
  readonly endedAt: Date;
}

export interface FailoverSwitch {
  readonly fromModelId: string | null;
  readonly toModelId: string | null;
  readonly fromModelName: string;
  readonly toModelName: string;
  /** 备用模型第一次尝试的全局编号（4 行场景里是 4）。 */
  readonly attemptNo: number;
  readonly errorCode: ModelErrorCode | null;
}

export interface FailoverGatewayOptions {
  readonly candidates: readonly FailoverCandidate[];
  /** 每个模型最多尝试次数（默认 3，含首次）。 */
  readonly maxAttemptsPerModel?: number;
  /** 首次重试等待（默认 400ms，指数退避；测试可设 0）。 */
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onAttempt?: (attempt: FailoverAttempt) => void | Promise<void>;
  readonly onSwitch?: (info: FailoverSwitch) => void | Promise<void>;
}

export interface FailoverGateway extends ChatGateway {
  /** 实际成功使用的候选（未成功前为 null）。 */
  lastUsed(): FailoverCandidate | null;
  /** 本次逻辑调用产生的尝试数。 */
  attemptCount(): number;
  /** 是否发生过模型切换。 */
  switched(): boolean;
}

export const DEFAULT_MAX_ATTEMPTS_PER_MODEL = 3;
export const DEFAULT_RETRY_DELAY_MS = 400;

const RETRYABLE_CODES: readonly ModelErrorCode[] = [
  'E_RATE_LIMIT',
  'E_MODEL_TIMEOUT',
  'E_UPSTREAM',
  'E_STREAM_TRUNCATED',
  'E_EMPTY_BODY',
];

export function isRetryableModelError(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && (RETRYABLE_CODES as readonly string[]).includes(code);
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function codeOf(error: unknown): ModelErrorCode {
  return error instanceof ModelGatewayError ? error.code : 'E_UPSTREAM';
}

/** 已推给用户的 token 数（>0 时禁止重试，避免重复文本）。 */
function partialLength(error: unknown): number {
  return error instanceof ModelGatewayError ? error.partialText.length : 0;
}

export function createFailoverGateway(options: FailoverGatewayOptions): FailoverGateway {
  const candidates = options.candidates;
  const maxAttempts = Math.max(1, options.maxAttemptsPerModel ?? DEFAULT_MAX_ATTEMPTS_PER_MODEL);
  const baseDelay = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const sleep = options.sleep ?? defaultSleep;

  let used: FailoverCandidate | null = null;
  let attemptsTotal = 0;
  let didSwitch = false;

  return {
    provider: candidates[0]?.gateway.provider ?? 'unknown',
    model: candidates[0]?.modelName ?? 'unknown',

    lastUsed: () => used,
    attemptCount: () => attemptsTotal,
    switched: () => didSwitch,

    async streamChat(request: ChatRequest, onChunk?: ChunkHandler): Promise<ChatResult> {
      used = null;
      attemptsTotal = 0;
      didSwitch = false;
      let lastError: unknown = null;
      let lastCode: ModelErrorCode | null = null;

      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]!;
        let emitted = 0;
        for (let attemptOfModel = 1; attemptOfModel <= maxAttempts; attemptOfModel += 1) {
          attemptsTotal += 1;
          const attemptNo = attemptsTotal;
          const startedAt = new Date();
          try {
            const result = await candidate.gateway.streamChat(request, (delta, meta) => {
              emitted += delta.length;
              onChunk?.(delta, meta);
            });
            const endedAt = new Date();
            await options.onAttempt?.({
              attemptNo,
              modelId: candidate.modelId,
              modelName: candidate.modelName,
              ok: true,
              errorCode: null,
              httpStatus: null,
              startedAt,
              endedAt,
            });
            used = candidate;
            return { ...result, model: candidate.gateway.model || candidate.modelName };
          } catch (error) {
            const code = codeOf(error);
            const httpStatus =
              error instanceof ModelGatewayError ? error.httpStatus : null;
            const endedAt = new Date();
            await options.onAttempt?.({
              attemptNo,
              modelId: candidate.modelId,
              modelName: candidate.modelName,
              ok: false,
              errorCode: code,
              httpStatus,
              startedAt,
              endedAt,
            });
            lastError = error;
            lastCode = code;

            // 已经上屏过内容 → 不能重放（否则文本重复），直接失败。
            if (emitted > 0 || partialLength(error) > 0) throw error;
            if (!isRetryableModelError(code)) break; // 换下一个模型，不重试

            if (attemptOfModel < maxAttempts) {
              const delay = Math.min(baseDelay * 2 ** (attemptOfModel - 1), 5_000);
              await sleep(delay);
              continue;
            }
          }
        }

        const next = candidates[index + 1];
        if (next !== undefined) {
          didSwitch = true;
          await options.onSwitch?.({
            fromModelId: candidate.modelId,
            toModelId: next.modelId,
            fromModelName: candidate.modelName,
            toModelName: next.modelName,
            attemptNo: attemptsTotal + 1,
            errorCode: lastCode,
          });
        }
      }

      throw lastError ?? new Error('没有可用的模型候选（failover candidates 为空）');
    },
  };
}
