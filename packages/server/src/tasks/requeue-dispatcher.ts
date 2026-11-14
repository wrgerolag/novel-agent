/**
 * 重新入队任务的派发器（审查 S-01）。
 *
 * 背景：任务执行体只活在发起它的进程里。把 `status` 改回 `running` 不会唤起任何东西，
 * 60 秒后对账按 E_QUEUE_LOST 又把它按回去——作者看到的是「继续后又自己停了」。
 *
 * 本派发器是**唯一**消费 requeue 的地方：
 * - 每 `intervalMs` 扫一次 `tasks(status='queued' AND requeue_count>0)`（新生任务不在此列，
 *   它们由创建方自己跑，避免抢跑）；
 * - 用 `claim()` 原子领取（只有 queued 能被领到，多进程/多实例不会重复执行）；
 * - 有 resumer → 交给它；没有 → 落 paused + `E_TASK_NOT_RESUMABLE`，并在任务卡上说明
 *   「这类任务不支持继续，请重新发起」。
 *
 * 与资源租约无关：租约已经下沉到模型调用层（S-02），派发器只负责「谁来跑」。
 */
'use strict';

import type { Logger } from '../logger';
import type { TasksRepository } from '@novel/storage';
import type { TaskResumerRegistry } from './task-resumers';

export interface RequeueDispatcherDeps {
  readonly tasks: TasksRepository;
  readonly resumers: TaskResumerRegistry;
  readonly logger: Logger;
  /** 进程标识（写进 tasks.runner_id，便于 /ops 诊断「谁在跑」）。 */
  readonly runnerId: string;
  /** 轮询间隔，默认 5s（对账 30s、心跳 20s，派发要更快才像「点了就动」）。 */
  readonly intervalMs?: number;
  /** 单次最多领几条，默认 5（避免启动瞬间把十来个任务一起拉起来抢显存）。 */
  readonly batchSize?: number;
  /** 领取租约，默认 5 分钟；执行期由心跳续租。 */
  readonly leaseMs?: number;
}

export interface RequeueTickResult {
  readonly scanned: number;
  readonly claimed: number;
  readonly dispatched: number;
  readonly unsupported: number;
}

export interface RequeueDispatcher {
  tick(): Promise<RequeueTickResult>;
  start(): void;
  stop(): void;
}

export function createRequeueDispatcher(deps: RequeueDispatcherDeps): RequeueDispatcher {
  const intervalMs = deps.intervalMs ?? 5_000;
  const batchSize = deps.batchSize ?? 5;
  const leaseMs = deps.leaseMs ?? 300_000;
  let timer: NodeJS.Timeout | null = null;
  let running = false;

  const tick = async (): Promise<RequeueTickResult> => {
    const queued = await deps.tasks.listRequeued(batchSize);
    let claimed = 0;
    let dispatched = 0;
    let unsupported = 0;
    for (const task of queued) {
      const claimedTask = await deps.tasks.claim(task.id, { runnerId: deps.runnerId, leaseMs });
      if (claimedTask === null) continue;
      claimed += 1;
      const resumer = deps.resumers.get(claimedTask.type);
      if (resumer === null) {
        unsupported += 1;
        await deps.tasks
          .pause(claimedTask.id, {
            errorCode: 'E_TASK_NOT_RESUMABLE',
            errorMessageJson: {
              failureReason: `E_TASK_NOT_RESUMABLE: 任务类型 ${claimedTask.type} 没有恢复入口`,
              actionsTaken: '已完成的单元保留',
              resumeFrom: '请重新发起该任务',
              attempt: claimedTask.requeueCount,
            },
          })
          .catch((error: unknown) => {
            deps.logger.warn('标记不可恢复任务失败', {
              taskId: claimedTask.id,
              err: error instanceof Error ? error.message : String(error),
            });
          });
        deps.logger.info('任务不支持继续，已落 paused', {
          taskId: claimedTask.id,
          type: claimedTask.type,
        });
        continue;
      }
      dispatched += 1;
      deps.logger.info('重新入队的任务被领取', { taskId: claimedTask.id, type: claimedTask.type });
      // 不 await：一个长任务会堵住整条派发循环。失败由 resumer 自己落库（与主动发起同口径）。
      void resumer(claimedTask).catch((error: unknown) => {
        deps.logger.error('重新入队的任务执行失败', {
          taskId: claimedTask.id,
          err: error instanceof Error ? error.message : String(error),
        });
        void deps.tasks
          .pause(claimedTask.id, {
            errorCode: 'E_TASK_FAILED',
            errorMessageJson: {
              failureReason: `E_TASK_FAILED: ${error instanceof Error ? error.message : String(error)}`,
              actionsTaken: '当前单元未提交，前序数据保留',
              resumeFrom: '重新发起任务',
              attempt: claimedTask.requeueCount,
            },
          })
          .catch(() => undefined);
      });
    }
    return { scanned: queued.length, claimed, dispatched, unsupported };
  };

  const runOnce = (): void => {
    if (running) return;
    running = true;
    void tick()
      .catch((error: unknown) => {
        deps.logger.warn('任务派发失败（下一轮重试）', {
          err: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        running = false;
      });
  };

  return {
    tick,
    start() {
      if (timer !== null) return;
      // 先立刻扫一次：上次进程留下的 requeue 任务不该再等一个轮询间隔才动。
      runOnce();
      timer = setInterval(runOnce, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}
