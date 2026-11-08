/**
 * 运行期任务心跳（配合 `reconcileTick` 的 60s 失联阈值）。
 *
 * 背景：`tasks.heartbeat_at` 只在少数路径更新（章边界提交、`updateProgress`），
 * 而一次长模型调用本身就要 30–90s，`ref_parse`/大纲/巡检这类「一步干到底」的任务
 * 中间完全不写心跳。对账循环一旦真的跑起来（第 3 批里接了 `startReconcileLoop`），
 * 这些健康任务会被判成「失联超过 60s」并置暂停——比不跑还糟。
 *
 * 所以心跳与对账循环必须同批上线：注册表每 20s 给所有在跑任务刷一次时间戳，
 * 35B 单章实测最长一次调用约 90s，20s 间隔给足两倍余量。
 *
 * 只负责「刷新」：状态是否 running 由 SQL 的 `WHERE status='running'` 兜底，
 * 任务落定后即便漏了 unregister，心跳也不会把完成态改回去。
 */
'use strict';

export interface TaskHeartbeatRegistry {
  register(taskId: string): void;
  unregister(taskId: string): void;
  /** 立即刷一次（测试与「长任务开始前」用）。 */
  beatNow(): Promise<void>;
  stop(): void;
  readonly size: number;
}

export interface CreateTaskHeartbeatInput {
  readonly beat: (taskId: string) => Promise<void>;
  /** 默认 20s（对账阈值 60s 的 1/3）。 */
  readonly intervalMs?: number;
  readonly onError?: (error: unknown, taskId: string) => void;
}

export function createTaskHeartbeat(input: CreateTaskHeartbeatInput): TaskHeartbeatRegistry {
  const intervalMs = input.intervalMs ?? 20_000;
  const ids = new Set<string>();
  let stopped = false;

  const beatAll = async (): Promise<void> => {
    if (stopped) return;
    await Promise.all(
      [...ids].map(async (taskId) => {
        try {
          await input.beat(taskId);
        } catch (error) {
          input.onError?.(error, taskId);
        }
      }),
    );
  };

  const timer = setInterval(() => {
    void beatAll();
  }, intervalMs);
  timer.unref?.();

  return {
    register: (taskId: string): void => {
      if (stopped) return;
      ids.add(taskId);
    },
    unregister: (taskId: string): void => {
      ids.delete(taskId);
    },
    beatNow: beatAll,
    stop: (): void => {
      stopped = true;
      ids.clear();
      clearInterval(timer);
    },
    get size(): number {
      return ids.size;
    },
  };
}
