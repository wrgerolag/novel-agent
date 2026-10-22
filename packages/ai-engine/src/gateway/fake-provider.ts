/**
 * FakeProvider —— 剧本驱动的确定性网关（S1-AI-01 验收③）。
 *
 * 存在的理由：**验收要求「3 次重放结果完全一致且 0 次真实网络调用」**。
 * 这不能靠真实 provider（不确定、要钱、要网），也不能靠 mock module（会把
 * 「网关的流式拼接逻辑」一起 mock 掉，等于没测）。所以：
 * - FakeProvider 实现**与真实网关同一个 ChatGateway 接口**，走同一套 meter/用例；
 * - 它按固定规则切块（每 4 字一块），保证重放时 chunk 序列也一致；
 * - 它**不碰 fetch**——测试里同时注入 ScriptedFetch 并断言 `calls() === 0`，
 *   即「网关路径没有被真实网络污染」。
 */
'use strict';

import { ModelGatewayError, type ModelErrorCode } from './errors';
import type { ChatGateway, ChatRequest, ChatResult, ChunkHandler } from './types';

export interface FakeTurn {
  /** 本次要输出的文本（按 4 字切块推送）。 */
  readonly text: string;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  /** 缓存命中输入 token（用于成本/缓存入账断言；缺省 0）。 */
  readonly cacheHitInputTokens?: number;
  readonly finishReason?: string | null;
  /** 本次直接抛错（用于「重试/降级」用例）。 */
  readonly error?: ModelErrorCode;
  /** 模拟首字延迟（默认 0，保持确定性）。 */
  readonly ttftMs?: number;
  /** 在指定字符偏移处截断（模拟流中途断开，抛 E_STREAM_TRUNCATED 并保留 partialText）。 */
  readonly truncateAt?: number;
}

export interface FakeGateway extends ChatGateway {
  /** 已调用次数（断言「只调了一次」或「重试了 N 次」）。 */
  calls(): number;
  /** 最后一次请求（断言 prompt/参数被正确传递）。 */
  lastRequest(): ChatRequest | null;
}

/** 固定切块长度（改成别的值会让「重放一致性」断言失去意义）。 */
export const FAKE_CHUNK_SIZE = 4;

export function createFakeGateway(
  turns: readonly FakeTurn[],
  options: { readonly model?: string; readonly provider?: string } = {},
): FakeGateway {
  let index = 0;
  let calls = 0;
  let last: ChatRequest | null = null;

  return {
    provider: options.provider ?? 'fake',
    model: options.model ?? 'fake-chat',

    calls: () => calls,
    lastRequest: () => last,

    async streamChat(request: ChatRequest, onChunk?: ChunkHandler): Promise<ChatResult> {
      calls += 1;
      last = request;
      const turn = turns[index];
      index += 1;
      if (turn === undefined) {
        throw new Error(`FakeProvider：剧本已耗尽（第 ${String(calls)} 次调用）`);
      }
      if (turn.error !== undefined) {
        throw new ModelGatewayError(turn.error, `FakeProvider：剧本要求抛出 ${turn.error}`);
      }

      const startedAt = Date.now();
      let text = '';
      let chunkIndex = 0;
      const cut = turn.truncateAt;
      for (let offset = 0; offset < turn.text.length; offset += FAKE_CHUNK_SIZE) {
        const end = Math.min(offset + FAKE_CHUNK_SIZE, turn.text.length);
        const visibleEnd = cut === undefined ? end : Math.min(end, cut);
        const delta = turn.text.slice(offset, visibleEnd);
        if (delta !== '') {
          text += delta;
          onChunk?.(delta, { index: chunkIndex });
          chunkIndex += 1;
        }
        if (cut !== undefined && cut < turn.text.length && visibleEnd >= cut) {
          throw new ModelGatewayError('E_STREAM_TRUNCATED', 'FakeProvider：剧本要求中途截断', {
            partialText: text,
          });
        }
      }

      const tokensOut = turn.tokensOut ?? text.length;
      return {
        text,
        usage: {
          tokensIn: turn.tokensIn ?? request.messages.reduce((sum, m) => sum + m.content.length, 0),
          tokensOut,
          ...(turn.cacheHitInputTokens === undefined ? {} : { cacheHitInputTokens: turn.cacheHitInputTokens }),
        },
        finishReason: turn.finishReason ?? 'stop',
        model: options.model ?? 'fake-chat',
        ttftMs: turn.ttftMs ?? null,
        durationMs: Date.now() - startedAt,
      };
    },
  };
}
