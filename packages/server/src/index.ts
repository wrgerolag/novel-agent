import type { DomainId } from '@novel/core-domain';
import type { EngineId } from '@novel/ai-engine';
import type { PromptLayer } from '@novel/prompt-kit';
import type { NovelId, Result } from '@novel/shared-types';
import type { RepoId } from '@novel/storage';

/**
 * HTTP 契约与用例编排层（架构 §3.2：允许依赖全部后端包；ui 只吃 HTTP 契约，
 * 禁止绕过 API 直连后端包）。
 *
 * S1-INF-02 起提供：app.ts（Fastify 工厂）、/doctor 路由、启动序（main.ts）、
 * JSON lines 日志、配置加载。业务路由与用例（works/refs/…）由 S1-API-* 挂载。
 *
 * 外部壳（ops/healthcheck.ts）经 `@novel/server/doctor` 子路径引用 doctor 运行时，
 * 不依赖本文件（避免 CLI 拉起 Fastify 全家桶）。
 */

/** 路由层主键（从 URL / 请求体解析后的实体 id）。 */
export type RouteId = NovelId;

/** 统一响应包装（错误码口径与 shared-types 的 Result 一致）。 */
export type ApiResult<T> = Result<T>;

export { createApp } from './app';
export type { AppOptions } from './app';
export { ConfigError, loadConfig, REQUIRED_KEYS } from './config';
export type { AppConfig, LogLevel, SyncMode } from './config';
export { createLogger, digestText, redact } from './logger';
export type { LogFields, Logger } from './logger';
export { dbUnavailableError } from './errors';
export { createOpsRuntime, OpsDbUnavailableError } from './ops/runtime';
export { hashFile, tidyRefFiles } from './authoring/ref-files';
export type { RefTidyReport, RefTidyStore } from './authoring/ref-files';
export { backfillRefProfiles, buildRefProfile, buildRefProfileText, refProfileSourceHash } from './authoring/ref-profile';
export type { RefProfileBackfillResult, RefProfileBuildOutcome, RefProfileStore } from './authoring/ref-profile';
export { resolveEmbeddingProvider, VECTOR_COLUMN_DIM } from './models/embedding-factory';
export type { OpsRuntime, ReconcileRequest } from './ops/runtime';
export type { ApiErrorBody } from './errors';

export type { DomainId, EngineId, PromptLayer, RepoId };
