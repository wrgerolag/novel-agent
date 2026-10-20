import type { DomainId } from '@novel/core-domain';
import type { PromptLayer } from '@novel/prompt-kit';
import type { NovelId } from '@novel/shared-types';
import type { RepoId } from '@novel/storage';

/**
 * AI 引擎（架构 §3.2：上下文 / 网关 / 校验 / 文风 / 计量 / 摘要 + 任务引擎；
 * 允许依赖 shared-types、core-domain、prompt-kit、storage，**不依赖 server**）。
 *
 * S1-AI-01 起提供：`gateway/`（OpenAI 兼容 + FakeProvider + SSE 解析 + 错误映射）
 * 与 `meter/`（每次调用写 usage_ledger）。其余模块在 S1-AI-* 展开。
 */

/** 引擎侧主键（任务 / 生成记录，与领域层同口径）。 */
export type EngineId = NovelId;

// ── 网关（S1-AI-01） ──
export { classifyFetchFailure, errorForStatus, ModelGatewayError, parseRetryAfterMs } from './gateway/errors';
export type { ModelErrorCode, ModelErrorOptions } from './gateway/errors';
export { createFakeGateway, FAKE_CHUNK_SIZE } from './gateway/fake-provider';
export { createGatewayFromConfig } from './gateway/from-config';
export type { FromConfigOptions } from './gateway/from-config';
export type { FakeGateway, FakeTurn } from './gateway/fake-provider';
export { createOpenAiCompatibleGateway } from './gateway/openai-compatible';
export type { OpenAiCompatibleOptions } from './gateway/openai-compatible';
export { parseFrame, parseSse } from './gateway/sse';
export type { SseEvent } from './gateway/sse';
export type {
  ChatGateway,
  ChatMessage,
  ChatRequest,
  ChatResult,
  ChatRole,
  ChatUsage,
  ChunkHandler,
} from './gateway/types';

// ── 计量（S1-AI-01） ──
export { createChatMeter, estimateTokens, UsageRecordError } from './meter/usage';
export type { ChatCallContext, ChatMeter } from './meter/usage';

export type { DomainId, PromptLayer, RepoId };
