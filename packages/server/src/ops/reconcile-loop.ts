/**
 * 运行期对账循环（ADR-07：每 30s 一次「修偏」，不做业务决策）。
 *
 * 此前这条循环**从来没有在运行期跑过**：`reconcileTick` 只有 `POST /ops/reconcile`
 * 手动触发，代码注释却写着「每 30s 由任务引擎跑」。后果是 ADR-07 里所有
 * 「心跳失联 / 租约丢失 / 活跃生成卡死」的自动修复全部失效——崩溃一次，
 * 卡住的章要等作者手动点，或者干脆永远撞 `ux_active_generation`。
 *
 * 三条纪律：
 * 1. **不重入**：上一轮没跑完就跳过这一拍（对账本身要扫表，堆叠只会更慢）；
 * 2. **不掀翻进程**：单轮失败只记 warn，下一拍照常；
 * 3. **可停**：返回 stop，关停时清掉定时器（测试也靠它收尾）。
 *
 * 注意：启用它之前必须先有任务心跳，否则 60s 阈值会把手上的长任务误判成失联并置暂停
 * （`tasks.heartbeat_at` 默认只在少数路径更新）。心跳与循环是同一批交付，不能拆开上线。
 */
'use strict';

import type { Logger } from '../logger';

export interface ReconcileLoop {
  /** 立即执行一次（不等下一拍）。 */
  tickNow(): Promise<void>;
  stop(): void;
  readonly running: boolean;
}

export interface StartReconcileLoopInput {
  readonly run: () => Promise<unknown>;
  readonly logger: Logger;
  readonly intervalMs?: number;
}

export function startReconcileLoop(input: StartReconcileLoopInput): ReconcileLoop {
  const intervalMs = input.intervalMs ?? 30_000;
  let inFlight = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (inFlight || stopped) return;
    inFlight = true;
    try {
      await input.run();
    } catch (error) {
      input.logger.warn('运行期对账失败（下一拍重试）', {
        err: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // 不因这个定时器把进程吊住（服务自己的生命周期由 listen/close 管）
  timer.unref?.();

  return {
    tickNow: tick,
    stop: (): void => {
      stopped = true;
      clearInterval(timer);
    },
    get running(): boolean {
      return !stopped;
    },
  };
}
