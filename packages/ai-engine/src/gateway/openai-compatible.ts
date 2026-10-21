/**
 * OpenAI 兼容网关（BYOK 一档；DeepSeek / Qwen / 任意兼容端点都能用）。
 *
 * 硬约束：
 * - **网络必须走 fetch seam**（架构 §3.4）：测试注入 `ScriptedFetch` 即可断言
 *   「0 次真实网络调用」，不需要 mock module。
 * - **超时靠 AbortController**，并且必须把 abort 映射成 `E_MODEL_TIMEOUT`（验收②）。
 * - **不在此处重试**：重试与换模型归 S1-AI-04（EX-04 的错误矩阵），这里只如实抛码。
 * - 文本与 usage 同源产出：流里没有 usage 时留 0，由 meter 层估算（避免「有一半没一半」）。
 */
'use strict';

import { realFetchStub, seam, type FetchStub } from '@novel/storage';
import { classifyFetchFailure, errorForStatus, ModelGatewayError } from './errors';
import { parseSse } from './sse';
import type { ChatGateway, ChatRequest, ChatResult, ChunkHandler } from './types';

export interface OpenAiCompatibleOptions {
  /** 形如 `https://api.deepseek.com/v1`（末尾斜杠会被去掉）。 */
  readonly baseUrl: string;
  /** 明文 Key（由 KeyVault 解出后传入；本层不落盘、不入日志）。 */
  readonly apiKey: string;
  /** 上游模型名（如 `deepseek-chat`）。 */
  readonly model: string;
  readonly provider?: string;
  /** 注入 fetch（默认取 seam：生产 = 原生 fetch）。 */
  readonly fetchStub?: FetchStub;
  /** 整次调用超时（默认 60s；首字超时另有 TTFT 门禁在 S1-AI-07）。 */
  readonly timeoutMs?: number;
}

interface OpenAiChunk {
  readonly choices?: readonly {
    readonly delta?: { readonly content?: string | null };
    readonly finish_reason?: string | null;
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
  };
}

/** 构造 OpenAI 兼容网关。 */
/** 把 fileIds 合进首条消息（OpenAI 兼容 content parts；无 fileIds 时原样返回）。 */
function toApiMessages(request: ChatRequest): unknown {
  const fileIds = request.fileIds ?? [];
  if (fileIds.length === 0) return request.messages;
  const fileParts = fileIds.map((fileId) => ({ type: 'file', file_id: fileId }));
  return request.messages.map((message, index) =>
    index === 0
      ? { role: message.role, content: [...fileParts, { type: 'text', text: message.content }] }
      : message,
  );
}

export function createOpenAiCompatibleGateway(options: OpenAiCompatibleOptions): ChatGateway {
  const base = options.baseUrl.replace(/\/+$/, '');
  const url = `${base}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const fetchImpl = options.fetchStub ?? seam<FetchStub>('fetch', realFetchStub);
  const provider = options.provider ?? 'openai-compatible';

  return {
    provider,
    model: options.model,

    async streamChat(request: ChatRequest, onChunk?: ChunkHandler): Promise<ChatResult> {
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let ttftMs: number | null = null;
      let text = '';
      let chunkIndex = 0;
      let finishReason: string | null = null;
      let tokensIn = 0;
      let tokensOut = 0;

      try {
        const response = await fetchImpl.fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify({
            model: options.model,
            messages: toApiMessages(request),
            stream: true,
            stream_options: { include_usage: true },
            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
            ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          throw errorForStatus(response.status, bodyText, response.headers);
        }

        if (response.body === null) {
          throw new ModelGatewayError('E_UPSTREAM', '模型响应没有 body（无法流式读取）');
        }

        try {
          for await (const event of parseSse(response.body)) {
            if (event.data.trim() === '[DONE]') break;
            let chunk: OpenAiChunk;
            try {
              chunk = JSON.parse(event.data) as OpenAiChunk;
            } catch {
              // 单帧坏 JSON 不该整段失败（厂商偶尔插入非 JSON 心跳）
              continue;
            }
            if (chunk.usage !== undefined) {
              tokensIn = chunk.usage.prompt_tokens ?? tokensIn;
              tokensOut = chunk.usage.completion_tokens ?? tokensOut;
            }
            const choice = chunk.choices?.[0];
            const delta = choice?.delta?.content ?? '';
            if (delta !== '') {
              if (ttftMs === null) ttftMs = Date.now() - startedAt;
              text += delta;
              onChunk?.(delta, { index: chunkIndex });
              chunkIndex += 1;
            }
            if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
              finishReason = choice.finish_reason;
            }
          }
        } catch (streamError) {
          // 流中途被切断（EX-06）：保留已收到的文本，让上层决定「续写 or 重试」
          if (streamError instanceof ModelGatewayError) throw streamError;
          throw new ModelGatewayError('E_STREAM_TRUNCATED', `模型流中断：${(streamError as Error).message}`, {
            partialText: text,
            cause: streamError,
          });
        }

        return {
          text,
          usage: { tokensIn, tokensOut },
          finishReason,
          model: options.model,
          ttftMs,
          durationMs: Date.now() - startedAt,
        };
      } catch (error) {
        if (error instanceof ModelGatewayError) {
          // 流被切断：把已收到的文本挂上去，调用方可以「保留已上屏内容」
          if (error.code === 'E_UPSTREAM' && text !== '' && error.partialText === '') {
            throw new ModelGatewayError(error.code, error.message, {
              ...(error.providerStatus === undefined ? {} : { providerStatus: error.providerStatus }),
              partialText: text,
              cause: error,
            });
          }
          throw error;
        }
        const classified = classifyFetchFailure(error);
        throw new ModelGatewayError(classified.code, classified.message, {
          partialText: text,
          cause: error,
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
