import type { DomainId } from '@novel/core-domain';
import type { PromptLayer } from '@novel/prompt-kit';
import type { NovelId } from '@novel/shared-types';
import type { RepoId } from '@novel/storage';

/**
 * AI 引擎（架构 §3.2：上下文 / 网关 / 校验 / 文风 / 计量 / 摘要 + 任务引擎；
 * 允许依赖 shared-types、core-domain、prompt-kit、storage，**不依赖 server**）。
 *
 * 骨架期占位：src/context/*、src/gateway/*、src/check/*、src/style/*、
 * src/meter/*、src/summarize/*、src/tasks/* 在 S1-AI-* 任务展开。
 */

/** 引擎侧主键（任务 / 生成记录，与领域层同口径）。 */
export type EngineId = NovelId;

export type { DomainId, PromptLayer, RepoId };
