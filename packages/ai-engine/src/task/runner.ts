/**
 * TaskRunner —— 进程内长任务引擎（S1-AI-08 / ADR-07）。
 *
 * 四层职责：
 * - PostgreSQL：任务/步骤/检查点/计费的唯一事实源（本文件只经 TaskRunnerStore）；
 * - Redis：唤醒信号 + 租约 + 广播（QueueStore 在 Redis 不可用时自动降级到内存）；
 * - 本文件：章边界循环、暂停/取消、3 次重试、心跳续租、错误四要素；
 * - 业务单元：由调用方注入 `runUnit`（章生成 + 章边界事务），Runner 不 import 模型/上下文。
 *
 * 关键语义：
 * - 暂停只在**章边界**生效：当前单元跑完后才停止，保证草稿完整；
 * - 单章失败 3 次 → 任务 paused，前序章保留（EX-12）；
 * - 进程崩溃后由 reconcileOnBoot 把 running → paused；恢复从 task_steps 继续，不重做 done；
 * - 租约拿不到就跳过（另一执行者在跑）；Redis 丢失不影响推进（PG 兜底轮询）。
 */
'use strict';

import type { QueueStore } from '@novel/storage';
import type {
  RunnerStep,
  RunnerTask,
  TaskErrorSummary,
  TaskRunResult,
  TaskRunnerOptions,
} from './types';

const RUNNABLE_STEP = new Set(['pending', 'running', 'failed']);
const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_RETRY_LIMIT = 3;
const DEFAULT_POLL_TIMEOUT_SEC = 5;

export interface TaskRunner {
  /** 阻塞循环，直到 stop()（调用方 `void runner.start()`）。 */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 单轮：先取唤醒信号，没有则按 PG 兜底轮询；处理一个任务。 */
  runOnce(): Promise<TaskRunResult>;
  /** 立即处理指定任务（API 建任务后可 kick；不阻塞调用方）。 */
  runTask(taskId: string): Promise<TaskRunResult>;
  kick(taskId: string): void;
  pauseTask(taskId: string): Promise<RunnerTask>;
  resumeTask(taskId: string): Promise<RunnerTask>;
  isRunning(): boolean;
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffOf(spec: TaskRunnerOptions['retryBackoffMs'], attempt: number): number {
  if (typeof spec === 'function') return Math.max(0, spec(attempt));
  if (typeof spec === 'number') return Math.max(0, spec);
  return Math.min(1_000 * 2 ** Math.max(0, attempt - 1), 10_000);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'E_TASK_UNIT_FAILED';
}

/** EX-12 / PRD 7.3-E：四要素错误摘要（JSON 落 tasks.error_message_json）。 */
export function buildErrorSummary(
  task: RunnerTask,
  step: RunnerStep,
  error: unknown,
  attempt: number,
): TaskErrorSummary {
  return {
    inputSummary: `作品 ${task.workId} · 单元 ${step.unitKey}`,
    actionsTaken: `已完成 ${String(task.doneUnits)}/${String(task.totalUnits)} 单元；当前单元未提交`,
    failureReason: `${codeOf(error)}: ${messageOf(error)}`,
    resumeFrom: step.unitKey,
    attempt,
    errorCode: codeOf(error),
  };
}

export function createTaskRunner(options: TaskRunnerOptions): TaskRunner {
  const store = options.store;
  const queue: QueueStore = options.queue;
  const runUnit = options.runUnit;
  const heartbeatMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
  const retryLimit = Math.max(1, options.retryLimit ?? DEFAULT_RETRY_LIMIT);
  const pollTimeoutSec = options.pollTimeoutSec ?? DEFAULT_POLL_TIMEOUT_SEC;
  const sleep = options.sleep ?? sleepDefault;
  const logger = options.logger;

  let running = false;
  let stopping = false;
  let abort = new AbortController();
  const inFlight = new Map<string, Promise<TaskRunResult>>();

  function nextStep(steps: readonly RunnerStep[]): RunnerStep | null {
    return steps.find((step) => RUNNABLE_STEP.has(step.status)) ?? null;
  }

  function startHeartbeat(taskId: string): () => void {
    const timer = setInterval(() => {
      void store.heartbeat(taskId).catch((error: unknown) => {
        logger?.warn('任务心跳失败', { taskId, err: messageOf(error) });
      });
      void queue.renewLease(taskId).catch(() => undefined);
    }, heartbeatMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async function runTaskInner(taskId: string): Promise<TaskRunResult> {
    let task = await store.getTask(taskId);
    if (task === null) return { status: 'skipped', taskId, reason: 'not_runnable' };
    if (task.status !== 'queued' && task.status !== 'running') {
      return { status: 'skipped', taskId, reason: 'not_runnable' };
    }
    if (stopping) return { status: 'skipped', taskId, reason: 'stopped' };

    // 租约先于 PG 状态推进：拿不到说明另一执行者在跑，本轮跳过。
    const lease = await queue.acquireLease(taskId);
    if (!lease.acquired) {
      logger?.info('任务租约被占用，跳过', { taskId, owner: lease.owner });
      return { status: 'skipped', taskId, reason: 'lease' };
    }

    let stopHeartbeat: (() => void) | null = null;
    try {
      if (task.status === 'queued') {
        try {
          task = await store.start(taskId);
        } catch (error) {
          const fresh = await store.getTask(taskId);
          if (fresh === null || fresh.status !== 'running') {
            logger?.warn('任务启动冲突，跳过', { taskId, err: messageOf(error) });
            return { status: 'skipped', taskId, reason: 'not_runnable' };
          }
          task = fresh;
        }
      }
      stopHeartbeat = startHeartbeat(taskId);
      await queue.broadcast(taskId, {
        type: 'task_started',
        doneUnits: task.doneUnits,
        totalUnits: task.totalUnits,
      });

      while (!stopping) {
        const fresh = await store.getTask(taskId);
        if (fresh === null) return { status: 'skipped', taskId, reason: 'not_runnable' };
        if (fresh.status === 'cancelled') {
          await queue.broadcast(taskId, { type: 'task_cancelled' });
          return { status: 'cancelled', taskId, doneUnits: fresh.doneUnits };
        }
        if (fresh.status === 'completed') {
          return { status: 'completed', taskId, doneUnits: fresh.doneUnits };
        }
        if (fresh.status !== 'running') {
          await queue.broadcast(taskId, { type: 'task_paused', doneUnits: fresh.doneUnits });
          return { status: 'paused', taskId, doneUnits: fresh.doneUnits };
        }
        if (fresh.pauseRequested) {
          const paused = await store.pause(taskId, {
            errorCode: 'E_USER_PAUSED',
            errorMessageJson: {
              inputSummary: `任务 ${taskId}`,
              actionsTaken: `已完成 ${String(fresh.doneUnits)}/${String(fresh.totalUnits)} 单元`,
              failureReason: 'E_USER_PAUSED: 用户请求暂停（章边界生效）',
              resumeFrom: fresh.currentUnit ?? '下一个未完成单元',
              errorCode: 'E_USER_PAUSED',
            },
          });
          await queue.broadcast(taskId, { type: 'task_paused', doneUnits: paused.doneUnits });
          return { status: 'paused', taskId, doneUnits: paused.doneUnits };
        }
        task = fresh;

        const step = nextStep(await store.listSteps(taskId));
        if (step === null) {
          const done = await store.complete(taskId);
          await queue.broadcast(taskId, {
            type: 'task_completed',
            doneUnits: done.doneUnits,
            totalUnits: done.totalUnits,
          });
          return { status: 'completed', taskId, doneUnits: done.doneUnits };
        }

        const outcome = await runStepWithRetry(task, step);
        if (outcome !== null) return outcome;
      }

      return { status: 'skipped', taskId, reason: 'stopped' };
    } finally {
      stopHeartbeat?.();
      await queue.releaseLease(taskId).catch(() => undefined);
    }
  }

  /** 返回 null = 该单元成功，继续下一个；否则是终止结果（暂停/取消/停止）。 */
  async function runStepWithRetry(
    task: RunnerTask,
    step: RunnerStep,
  ): Promise<TaskRunResult | null> {
    let attempt = step.attempt;
    while (!stopping) {
      // 章边界再确认一次状态：并发 pause 若发生在上一轮检查之后，不能开启新章。
      const before = await store.getTask(task.id);
      if (before === null) return { status: 'skipped', taskId: task.id, reason: 'not_runnable' };
      if (before.status !== 'running' || before.pauseRequested) return null;

      const started = await store.startStep(task.id, step.unitKey);
      attempt = started.attempt;
      try {
        await runUnit({ task: before, step: started, signal: abort.signal });
        const after = await store.getStep(task.id, step.unitKey);
        if (after === null || after.status !== 'done') {
          throw new Error(`单元 ${step.unitKey} 返回成功但检查点未 done（章边界事务缺失）`);
        }
        const latest = await store.getTask(task.id);
        await queue.broadcast(task.id, {
          type: 'task_progress',
          unitKey: step.unitKey,
          doneUnits: latest?.doneUnits ?? task.doneUnits + 1,
          totalUnits: task.totalUnits,
        });
        return null;
      } catch (error) {
        if (stopping) return { status: 'skipped', taskId: task.id, reason: 'stopped' };
        const summary = buildErrorSummary(before, started, error, attempt);
        await store.failStep(task.id, step.unitKey, summary).catch((failError: unknown) => {
          logger?.warn('记录检查点失败时出错', {
            taskId: task.id,
            unitKey: step.unitKey,
            err: messageOf(failError),
          });
        });
        if (attempt >= retryLimit) {
          const paused = await store.pause(task.id, {
            errorCode: 'E_TASK_RETRY_EXHAUSTED',
            errorMessageJson: summary,
          });
          logger?.error('单章连续失败，任务已暂停', {
            taskId: task.id,
            unitKey: step.unitKey,
            attempt,
            err: messageOf(error),
          });
          await queue.broadcast(task.id, {
            type: 'task_failed',
            unitKey: step.unitKey,
            doneUnits: paused.doneUnits,
            errorCode: 'E_TASK_RETRY_EXHAUSTED',
          });
          return { status: 'paused', taskId: task.id, doneUnits: paused.doneUnits, error };
        }
        logger?.warn('单章失败，准备重试', {
          taskId: task.id,
          unitKey: step.unitKey,
          attempt,
          retryLimit,
          err: messageOf(error),
        });
        await sleep(backoffOf(options.retryBackoffMs, attempt));
      }
    }
    return { status: 'skipped', taskId: task.id, reason: 'stopped' };
  }

  async function runTask(taskId: string): Promise<TaskRunResult> {
    const existing = inFlight.get(taskId);
    if (existing !== undefined) return existing;
    const promise = runTaskInner(taskId).finally(() => inFlight.delete(taskId));
    inFlight.set(taskId, promise);
    return promise;
  }

  async function runOnce(): Promise<TaskRunResult> {
    const wake = await queue.drainWake(pollTimeoutSec);
    let taskId = wake.taskId;
    if (taskId === null) {
      const runnable = await store.listRunnable();
      taskId = runnable[0]?.id ?? null;
    }
    if (taskId === null) return { status: 'idle' };
    return runTask(taskId);
  }

  return {
    isRunning: () => running,

    async start() {
      if (running) return;
      running = true;
      stopping = false;
      abort = new AbortController();
      try {
        while (running) {
          await runOnce();
        }
      } finally {
        running = false;
      }
    },

    async stop() {
      running = false;
      stopping = true;
      abort.abort();
      await Promise.allSettled([...inFlight.values()]);
    },

    runOnce,
    runTask,

    kick(taskId) {
      void runTask(taskId);
    },

    async pauseTask(taskId) {
      const task = await store.requestPause(taskId);
      if (task.status === 'paused') {
        await queue.broadcast(taskId, {
          type: 'task_paused',
          doneUnits: task.doneUnits,
          reason: 'E_USER_PAUSED',
        });
      }
      return task;
    },

    async resumeTask(taskId) {
      const task = await store.resume(taskId);
      await queue.wake(taskId);
      return task;
    },
  };
}
