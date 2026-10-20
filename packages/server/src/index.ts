import type { DomainId } from '@novel/core-domain';
import type { EngineId } from '@novel/ai-engine';
import type { PromptLayer } from '@novel/prompt-kit';
import type { NovelId, Result } from '@novel/shared-types';
import type { RepoId } from '@novel/storage';

/**
 * HTTP 契约与用例编排层（架构 §3.2：允许依赖全部后端包；ui 只吃 HTTP 契约，
 * 禁止绕过 API 直连后端包）。
 *
 * 骨架期占位：app.ts（Fastify 实例）、routes/*、usecases/*、sse/*、plugins/*
 * 在 S1-API-* / S1-INF-02 展开。
 */

/** 路由层主键（从 URL / 请求体解析后的实体 id）。 */
export type RouteId = NovelId;

/** 统一响应包装（错误码口径与 shared-types 的 Result 一致）。 */
export type ApiResult<T> = Result<T>;

export type { DomainId, EngineId, PromptLayer, RepoId };
