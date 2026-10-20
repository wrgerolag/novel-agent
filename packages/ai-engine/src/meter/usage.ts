/**
 * 调用计量（S1-AI-01 验收③「每次调用写 usage_ledger」/ FR-14 / §9.4）。
 *
 * 三条口径：
 * 1. **一次调用一条账本**：成功即写，token 必须有值——provider 不返回 usage 时按
 *    PRD 的 1 token ≈ 1.7 字反推（`estimateTokens`），不允许写 0/空。
 * 2. **成本不在网关算**：S1 只把 `costMicro` 透传（默认 0n）；按 `price_table` +
 *    峰谷/缓存价计算归 S1-AI-04（FR-14 的误差门禁在那里）。
 * 3. **写账本失败要抛**：计量是成本看板的唯一数据源，静默丢一条 = 看板长期偏小；
 *    抛错让任务引擎按「章」重试（`task_steps` 唯一键保证不重复扣费）。
 */
'use strict';

import type { UsageLedgerRepository } from '@novel/storage';
import type { ChatGateway, ChatRequest, ChatResult, ChunkHandler } from '../gateway/types';

/** 一次调用的业务上下文（决定账本挂在哪个作品/章节/任务上）。 */
export interface ChatCallContext {
  readonly workId?: string | null;
  readonly chapterId?: string | null;
  readonly taskId?: string | null;
  readonly generationId?: string | null;
  /** `model_configs.id`（uuid）；缺省则不关联模型行（成本按 model 名归集时会丢，故建议必填）。 */
  readonly modelConfigId?: string | null;
  readonly mode?: 'byok' | 'platform' | null;
  readonly role?: 'memory' | 'writer' | 'auditor' | null;
  /** 成本（微元）；S1-AI-01 不传 = 0n。 */
  readonly costMicro?: bigint;
  /** 缓存命中/未命中的输入 token 拆分（v1.5；缺省时全部算未命中）。 */
  readonly cacheHitInputTokens?: number;
}

export interface ChatMeter {
  /** 透传网关调用 + 落账本（返回的是「实际记账」的 usage）。 */
  call(
    gateway: ChatGateway,
    request: ChatRequest,
    context: ChatCallContext,
    onChunk?: ChunkHandler,
  ): Promise<ChatResult>;
  /** 读作品累计成本（微元）——成本看板与预算告警用。 */
  sumCostMicro(workId: string): Promise<bigint>;
}

/** 计量写入失败（区别于模型失败：文本已产出但账没记上）。 */
export class UsageRecordError extends Error {
  readonly code = 'E_USAGE_RECORD_FAILED';
  readonly httpStatus = 500;

  override readonly cause: unknown;

  constructor(cause: unknown) {
    super(`用量记账失败：${(cause as Error)?.message ?? String(cause)}`);
    this.name = 'UsageRecordError';
    this.cause = cause;
  }
}

/** token 估算（PRD 口径：1 token ≈ 1.7 字；只用于 provider 未返回 usage 的兜底）。 */
export function estimateTokens(text: string): number {
  if (text === '') return 0;
  return Math.max(1, Math.ceil(text.length / 1.7));
}

/** 构造计量器。 */
export function createChatMeter(deps: { readonly usage: UsageLedgerRepository }): ChatMeter {
  return {
    async call(gateway, request, context, onChunk) {
      const result = await gateway.streamChat(request, onChunk);

      const promptText = request.messages.map((m) => m.content).join('\n');
      const tokensIn = result.usage.tokensIn > 0 ? result.usage.tokensIn : estimateTokens(promptText);
      const tokensOut =
        result.usage.tokensOut > 0 ? result.usage.tokensOut : estimateTokens(result.text);

      try {
        await deps.usage.record({
          workId: context.workId ?? null,
          chapterId: context.chapterId ?? null,
          taskId: context.taskId ?? null,
          generationId: context.generationId ?? null,
          modelId: context.modelConfigId ?? null,
          mode: context.mode ?? 'byok',
          role: context.role ?? 'writer',
          tokensIn,
          tokensOut,
          cacheHitInputTokens: context.cacheHitInputTokens ?? 0,
          cacheMissInputTokens: Math.max(tokensIn - (context.cacheHitInputTokens ?? 0), 0),
          costMicro: context.costMicro ?? 0n,
        });
      } catch (error) {
        throw new UsageRecordError(error);
      }

      // 回填「实际记账」的 token，避免调用方拿到的 usage 与账本不一致
      return {
        ...result,
        usage: {
          tokensIn,
          tokensOut,
          ...(result.usage.cacheHitInputTokens === undefined
            ? {}
            : { cacheHitInputTokens: result.usage.cacheHitInputTokens }),
        },
      };
    },

    sumCostMicro(workId) {
      return deps.usage.sumCostMicro(workId);
    },
  };
}
