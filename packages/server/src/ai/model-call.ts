/**
 * 模型调用的唯一出口（超时 / 取消 / 计量 / 失败可见）。
 *
 * 背景（审查取证）：主笔一条链有 failover、有计量、有取消；其余十几处辅助调用
 * （大纲候选/修订/展开、局部建议、续写、档案抽取）各自直接 `gateway.streamChat`——
 * 没有超时（唯一一个 40s 常量是死代码）、不看取消（任务被取消了照样把这一轮烧完）、
 * 不写 `usage_ledger`（成本看板对它们完全是瞎的）。同一件事四种待遇。
 *
 * 本模块只做四件事，不做路由（谁用哪个模型由调用方决定）：
 * 1. **超时**：到点 abort 并抛 `E_MODEL_TIMEOUT`，带上场景名与毫秒数；
 * 2. **取消**：调用前与返回后各查一次 `isCancelled`（协作式取消，任务已取消就不再花下一次钱）；
 * 3. **计量**：拿到 usage 后交给调用方的 `recordUsage`（账本口径仍由调用方决定角色与价格）；
 * 4. **可观测**：`onEvent` 把「开始/超时/取消/记账失败」交给运行时写 events 或日志。
 */
'use strict';

import type { ChatGateway, ChatRequest, ChatResult } from '@novel/ai-engine';

/** 默认超时：调用方与网关都没配置时兜底 60s。本机主笔实际按 capabilities.timeout_ms（30 分钟）走。 */
export const MODEL_CALL_TIMEOUT_MS = 60_000;

/**
 * 有效超时的优先级：场景显式覆盖 > 网关自带（`capabilities.timeout_ms`）> 60s 兜底。
 *
 * 曾经这里只认场景覆盖，缺省一律 60s——而网关自己按 30 分钟 abort。
 * 结果就是本机主笔写个 L0 候选要 1–3 分钟，60s 一到 `callModel` 先判超时，
 * 大纲候选「每次成功一两份、其余全超时」、修订直接 E_TASK_UNIT_FAILED，
 * 而模型其实还在正常生成。上游比本层更懂自己的速度，所以以它为准。
 */
function resolveTimeoutMs(gateway: ChatGateway, overrideMs: number | undefined): number {
  if (overrideMs !== undefined) return overrideMs;
  if (typeof gateway.timeoutMs === 'number' && gateway.timeoutMs > 0) return gateway.timeoutMs;
  return MODEL_CALL_TIMEOUT_MS;
}

export class ModelCallTimeoutError extends Error {
  readonly code = 'E_MODEL_TIMEOUT';
  constructor(scene: string, timeoutMs: number) {
    super(`模型调用超时（${scene}，${String(timeoutMs)}ms 未返回）`);
    this.name = 'ModelCallTimeoutError';
  }
}

export class ModelCallCancelledError extends Error {
  readonly code = 'E_MODEL_CANCELLED';
  constructor(scene: string) {
    super(`模型调用已取消（${scene}）`);
    this.name = 'ModelCallCancelledError';
  }
}

export interface ModelCallHooks {
  /** 场景名，进超时/取消文案与事件 detail。 */
  readonly scene: string;
  readonly timeoutMs?: number;
  /** 协作式取消：真实任务的取消是「库里状态变了」，不是内存里的 AbortController。 */
  readonly isCancelled?: () => Promise<boolean>;
  /** 记账（各调用方角色/价格不同，这里不替它决定）。 */
  readonly recordUsage?: (usage: {
    readonly tokensIn: number;
    readonly tokensOut: number;
    readonly cacheHitInputTokens: number;
  }) => Promise<void>;
  /** 事件出口（运行时注入：写 events / 日志）。实现方自己决定失败怎么办。 */
  readonly onEvent?: (event: {
    readonly level: 'info' | 'warn' | 'error';
    readonly message: string;
    readonly detail?: Record<string, unknown>;
  }) => void;
}

/**
 * 调一次模型。成功才记账；超时/取消/上游失败都不记账（没有产出就没有费用口径）。
 * 记账失败不回滚文本：文本已经付过钱了，丢掉它只会让作者再付一次。
 */
export async function callModel(
  gateway: ChatGateway,
  request: ChatRequest,
  hooks: ModelCallHooks,
): Promise<ChatResult> {
  const timeoutMs = resolveTimeoutMs(gateway, hooks.timeoutMs);
  if (hooks.isCancelled !== undefined && (await hooks.isCancelled())) {
    throw new ModelCallCancelledError(hooks.scene);
  }

  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new ModelCallTimeoutError(hooks.scene, timeoutMs));
    }, timeoutMs);
  });

  let result: ChatResult;
  try {
    result = await Promise.race([gateway.streamChat(request), timeout]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    hooks.onEvent?.({
      level: timedOut ? 'warn' : 'error',
      message: `模型调用失败：${hooks.scene}`,
      detail: { scene: hooks.scene, timeoutMs, elapsedMs: Date.now() - startedAt, error: message },
    });
    throw error;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  // 返回后立刻再看一次取消：任务已被取消时，这一轮的结果按「取消」处理，不往下游写。
  if (hooks.isCancelled !== undefined && (await hooks.isCancelled())) {
    hooks.onEvent?.({
      level: 'info',
      message: `模型调用完成但任务已取消：${hooks.scene}`,
      detail: { scene: hooks.scene, elapsedMs: Date.now() - startedAt },
    });
    throw new ModelCallCancelledError(hooks.scene);
  }

  if (hooks.recordUsage !== undefined) {
    try {
      await hooks.recordUsage({
        tokensIn: result.usage.tokensIn,
        tokensOut: result.usage.tokensOut,
        cacheHitInputTokens: result.usage.cacheHitInputTokens ?? 0,
      });
    } catch (error) {
      hooks.onEvent?.({
        level: 'error',
        message: `模型用量记账失败：${hooks.scene}`,
        detail: { scene: hooks.scene, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  hooks.onEvent?.({
    level: 'info',
    message: `模型调用完成：${hooks.scene}`,
    detail: {
      scene: hooks.scene,
      elapsedMs: Date.now() - startedAt,
      tokensIn: result.usage.tokensIn,
      tokensOut: result.usage.tokensOut,
    },
  });
  return result;
}
