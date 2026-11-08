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
import { assertAsciiConfig } from './ascii-guard';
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
    readonly delta?: {
      readonly content?: string | null;
      /** llama.cpp 的思考通道（`--reasoning-format deepseek`）。 */
      readonly reasoning_content?: string | null;
      /** Ollama 兼容层的思考通道，字段名与上面不同。 */
      readonly reasoning?: string | null;
    };
    readonly finish_reason?: string | null;
  }[];
  /**
   * 用量统计。**可能是 `null`**：OpenAI 官方与百炼（DashScope 兼容模式）在
   * `stream_options.include_usage` 下，每一帧都带 `"usage": null`，只有最后一帧是对象。
   * 早先只判 `!== undefined`，遇到 null 直接读 `.prompt_tokens` 抛 TypeError，
   * 又被兜成「模型流中断」——看着像网络断，实际是我方解析缺陷（2026-11-03 实踩）。
   */
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
  } | null;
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

/**
 * 采样参数转请求体字段（只发设过的键）。
 * `repeat_penalty` / `seed` 不是 OpenAI 标准字段，但 llama.cpp 与 Ollama 的兼容层都直接收；
 * 远端厂商收到不认识的键会忽略，所以这里不做 provider 分支。
 * `think` 走 `chat_template_kwargs.enable_thinking`：模板里带 think 标签的模型
 * （本机四个候选全是）一旦开思考，正文就可能只出现在思考块里，而本网关只取 `delta.content`。
 */
function samplingBody(sampling: ChatRequest['sampling']): Record<string, unknown> {
  if (sampling === undefined) return {};
  const body: Record<string, unknown> = {};
  if (sampling.topP !== undefined) body['top_p'] = sampling.topP;
  if (sampling.repeatPenalty !== undefined) body['repeat_penalty'] = sampling.repeatPenalty;
  if (sampling.seed !== undefined) body['seed'] = sampling.seed;
  if (sampling.think !== undefined) body['chat_template_kwargs'] = { enable_thinking: sampling.think === 'on' };
  return body;
}

/**
 * 流内异常是不是「我方解析缺陷」（而不是网络/上游中断）。
 *
 * 判据：是 `TypeError` 且文案里没有网络特征词。`usage: null` 那种
 * `Cannot read properties of null (reading 'prompt_tokens')` 归此类；
 * undici 的 `terminated` / `fetch failed` / `socket hang up` 不算（那是真断流，可续写）。
 * 抽成纯函数是为了能单测——为它造一个必崩的坏帧，代价比收益大。
 */
export function isParserDefect(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  return !/terminated|fetch failed|socket|network|aborted|other side closed|ECONN/iu.test(error.message);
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
    // 暴露给上层（callModel）：上游 abort 用的是这个值，上层计时器应与它对齐，
    // 不能再用 60s 默认值把本机主笔的 30 分钟配置压掉。
    timeoutMs,
    async streamChat(request: ChatRequest, onChunk?: ChunkHandler): Promise<ChatResult> {
      // 坏字符（全角冒号之类）必须在 fetch 之前拦：否则 Node 抛 ByteString TypeError，
      // 会被兜成「模型服务不可达」，排查方向整体跑偏（见 ascii-guard.ts 的由来）。
      assertAsciiConfig('Key', options.apiKey);
      assertAsciiConfig('baseUrl', options.baseUrl, 'E_UPSTREAM');
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let ttftMs: number | null = null;
      let text = '';
      let chunkIndex = 0;
      let finishReason: string | null = null;
      let reasoningChars = 0;
      let tokensIn = 0;
      let tokensOut = 0;

      try {
        const response = await fetchImpl.fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // 无 Key 时整个头都不发：`Bearer `（空值）会被部分网关判成坏请求，
            // 而本机服务（Ollama / llama.cpp）的语义就是不带鉴权。
            ...(options.apiKey.trim() === ''
              ? {}
              : { authorization: `Bearer ${options.apiKey}` }),
          },
          body: JSON.stringify({
            model: options.model,
            messages: toApiMessages(request),
            stream: true,
            stream_options: { include_usage: true },
            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
            ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
            ...samplingBody(request.sampling),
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
            // `usage: null` 是常态（见 OpenAiChunk.usage 的注释），只有末帧才是对象
            if (chunk.usage !== undefined && chunk.usage !== null) {
              tokensIn = chunk.usage.prompt_tokens ?? tokensIn;
              tokensOut = chunk.usage.completion_tokens ?? tokensOut;
            }
            const choice = chunk.choices?.[0];
            const delta = choice?.delta?.content ?? '';
            // 思考通道只计数，不进 text、不上屏、不入库：正文为空时要靠它判断
            // 是「模型没答」还是「答案全躲在思考块里」（后者的修法是关思考，不是重试措辞）。
            const reasoningDelta = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? '';
            if (reasoningDelta !== '') reasoningChars += reasoningDelta.length;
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
          const detail = (streamError as Error).message;
          // 读流失败与「我方解析崩了」要分开说：两者都保留 partialText，但前者是网络、
          // 后者是缺陷（2026-11-03 的 `usage: null` 就是这样被报成「流中断」的）。
          if (isParserDefect(streamError)) {
            throw new ModelGatewayError('E_UPSTREAM', `模型响应结构异常（我方解析缺陷，不是网络问题）：${detail}`, {
              partialText: text,
              cause: streamError,
            });
          }
          throw new ModelGatewayError('E_STREAM_TRUNCATED', `模型流中断：${detail}`, {
            partialText: text,
            cause: streamError,
          });
        }

        if (text.trim() === '') {
          // 空正文在这里拦，不在生成层拦：故障切换只在网关抛错时才会换下一个候选模型，
          // 放到用例层抛就成了「整章失败」而不是「换个模型再试」。
          throw new ModelGatewayError(
            'E_EMPTY_BODY',
            reasoningChars > 0
              ? `模型 ${options.model} 正文为空，但收到 ${String(reasoningChars)} 字思考内容——` +
                '答案全躲在思考块里（网关只取 delta.content）。给该模型路由加 think:"off"，' +
                '或让本机服务带 --reasoning off 启动'
              : `模型 ${options.model} 正文为空（未收到任何内容增量）`,
            { partialText: '' },
          );
        }

        return {
          text,
          usage: { tokensIn, tokensOut },
          finishReason,
          reasoningChars,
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
        // 端点必须带上：`fetch failed` 本身没有信息量，写出 URL 才能一眼看出
        // 是哪个模型、是不是本机服务没起（2026-11-03：三个候选全失败，实际是 127.0.0.1:8137 没在听）。
        const withEndpoint = classified.message.includes(url)
          ? classified.message
          : `${classified.message}（${url}）`;
        throw new ModelGatewayError(classified.code, withEndpoint, {
          partialText: text,
          cause: error,
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
