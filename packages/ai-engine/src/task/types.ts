/**
 * 长任务引擎契约（S1-AI-08 / ADR-07）。
 *
 * 纪律：Runner 只依赖本文件的窄接口，不 import pg/ioredis；
 * PG 适配在 store.ts，Redis 三原语在 storage/redis/queue.ts。
 */
'use strict';

/** Runner 视角的任务快照（只保留调度需要的字段）。 */
export interface RunnerTask {
  readonly id: string;
  readonly workId: string;
  readonly type: string;
  readonly status: string;
  readonly doneUnits: number;
  readonly totalUnits: number;
  readonly currentUnit: string | null;
  /** 章边界暂停请求（true 时 Runner 在下一个单元边界置 paused）。 */
  readonly pauseRequested: boolean;
  readonly payload: Record<string, unknown> | null;
  readonly errorMessageJson: Record<string, unknown> | null;
}

export interface RunnerStep {
  readonly unitKey: string;
  readonly status: string;
  readonly attempt: number;
  readonly resultVersionId: string | null;
}

/** EX-12 / PRD 7.3-E 统一接管契约的四要素（外加可选的错误码/尝试次数）。 */
export interface TaskErrorSummary {
  /** 哪本书 / 哪一章 / 哪些上下文。 */
  readonly inputSummary: string;
  /** 已完成多少单元 / 已执行动作。 */
  readonly actionsTaken: string;
  /** 错误码 + 一句话。 */
  readonly failureReason: string;
  /** 从哪个 unitKey 继续。 */
  readonly resumeFrom: string;
  readonly attempt?: number;
  readonly errorCode?: string;
  readonly [key: string]: unknown;
}

export interface RunUnitContext {
  readonly task: RunnerTask;
  readonly step: RunnerStep;
  /** 进程停止时 abort；章边界暂停不会 abort（保证草稿完整）。 */
  readonly signal: AbortSignal;
}

/** 执行一个业务单元（一章）。成功返回前必须已提交章边界事务（step done）。 */
export type RunUnit = (context: RunUnitContext) => Promise<void>;

/** Runner 需要的最小存储面（PG 适配见 store.ts；测试可用内存实现）。 */
export interface TaskRunnerStore {
  getTask(taskId: string): Promise<RunnerTask | null>;
  /** queued + running（resume 后是 running，必须能被兜底轮询捞到）。 */
  listRunnable(): Promise<readonly RunnerTask[]>;
  start(taskId: string): Promise<RunnerTask>;
  heartbeat(taskId: string): Promise<void>;
  pause(
    taskId: string,
    input: { errorCode: string; errorMessageJson: TaskErrorSummary },
  ): Promise<RunnerTask>;
  /** 请求暂停：running 只置标记；queued 直接 paused（Runner 边界消费）。 */
  requestPause(taskId: string): Promise<RunnerTask>;
  /** paused/failed → running。 */
  resume(taskId: string): Promise<RunnerTask>;
  complete(taskId: string): Promise<RunnerTask>;
  listSteps(taskId: string): Promise<readonly RunnerStep[]>;
  startStep(taskId: string, unitKey: string): Promise<RunnerStep>;
  failStep(taskId: string, unitKey: string, checkpoint: Record<string, unknown>): Promise<RunnerStep>;
  getStep(taskId: string, unitKey: string): Promise<RunnerStep | null>;
}

export interface TaskRunnerLogger {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

export type RetryBackoff = number | ((attempt: number) => number);

export interface TaskRunnerOptions {
  readonly store: TaskRunnerStore;
  /** QueueStore（Redis 不可用时自动降级到内存，Runner 不需要感知）。 */
  readonly queue: import('@novel/storage').QueueStore;
  readonly runUnit: RunUnit;
  readonly heartbeatIntervalMs?: number;
  readonly retryLimit?: number;
  readonly retryBackoffMs?: RetryBackoff;
  readonly pollTimeoutSec?: number;
  readonly logger?: TaskRunnerLogger;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type TaskRunResult =
  | { readonly status: 'idle' }
  | { readonly status: 'skipped'; readonly taskId: string; readonly reason: 'lease' | 'not_runnable' | 'stopped' }
  | { readonly status: 'paused'; readonly taskId: string; readonly doneUnits: number; readonly error?: unknown }
  | { readonly status: 'completed'; readonly taskId: string; readonly doneUnits: number }
  | { readonly status: 'cancelled'; readonly taskId: string; readonly doneUnits: number };
