/**
 * 模型网关的类型契约（FR-13 基础 / 架构 §3.2 ai-engine）。
 *
 * 设计要点：
 * - **网关只做「一次调用」**：不读库、不管重试策略、不管成本——那些属于用例层与 S1-AI-04。
 * - **流式优先**：`streamChat` 是所有调用的唯一入口（非流式由 `stream:false` 兼容），
 *   因为 FR-02 要求逐字上屏；把两条路径分开会得到两套错误映射。
 * - **计量随结果返回**：`usage` 与文本同源产出，避免「正文回来了但 token 丢了」。
 */
'use strict';

import type { ChatSampling } from '@novel/shared-types';

/** 支持的角色（与 OpenAI 兼容协议一致）。 */
export type ChatRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string;
}

export interface ChatRequest {
  readonly messages: readonly ChatMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  /**
   * 采样旋钮（本机模型没有厂商侧默认值，复读与思考全靠这里）。
   * 由 `shared-types.normalizeSampling` 从路由参数校验产出；`think:'off'` 对应
   * `chat_template_kwargs.enable_thinking=false`——四个本机候选模板里都有 think 标签，
   * 而本网关只取 `delta.content`，思考一开正文就可能为空。
   */
  readonly sampling?: ChatSampling;
  /**
   * 前缀缓存分界（v1.5 `generations.cache_prefix_hash` 的输入；S1 只透传不解释）。
   * 协议侧对应 `cache_prefix` / `prompt_cache_key` 之类的厂商扩展。
   */
  readonly cachePrefix?: string;
  /**
   * file-id 引用（S2-AI-06 记忆官/巡检）。
   * OpenAI 兼容协议下转成首条消息的 `[{type:'file', file_id}, {type:'text', text}]` 内容数组；
   * **具体厂商字段差异需在 POC-07 真机核对**（当前至少保证请求可表达、FakeProvider 可断言）。
   */
  readonly fileIds?: readonly string[];
}

/** token 计量（缺失时由 meter 估算，见 meter/usage.ts）。 */
export interface ChatUsage {
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheHitInputTokens?: number;
}

export interface ChatResult {
  readonly text: string;
  readonly usage: ChatUsage;
  readonly finishReason: string | null;
  readonly model: string;
  /** 首字延迟（ms）；流式才有。 */
  readonly ttftMs: number | null;
  readonly durationMs: number;
  /**
   * 思考块字符数（`delta.reasoning_content` / `delta.reasoning` 的长度合计，**不进正文、不入库**）。
   * 只留计数不留文本：正文为空时要靠它区分「模型没答」还是「答案躲在思考块里」，
   * 而把思维存进章节版本是另一种污染。
   */
  readonly reasoningChars?: number;
}

/** 流式回调（每收到一段增量调用一次；SSE 帧序与文本一一对应）。 */
export type ChunkHandler = (delta: string, meta: { readonly index: number }) => void;

/** 网关接口（FakeProvider 与真实 provider 实现同一个面）。 */
export interface ChatGateway {
  readonly provider: string;
  readonly model: string;
  /**
   * 本网关一次调用的超时（毫秒）。来源是 `model_configs.capabilities.timeout_ms`，
   * 缺省时由调用方决定（server 侧 `callModel` 兜底 60s）。
   *
   * 为什么要暴露：`callModel` 自己也有计时器，此前固定 60s，把本机主笔配置的
   * 30 分钟直接压掉了——大纲候选/修订每次都在 60s 被判超时。上游超时以本字段为准，
   * `callModel` 不再用默认值覆盖它。
   */
  readonly timeoutMs?: number;
  streamChat(request: ChatRequest, onChunk?: ChunkHandler): Promise<ChatResult>;
}
