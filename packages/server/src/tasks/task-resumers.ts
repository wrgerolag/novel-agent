/**
 * 「重新入队」的执行体注册表（审查 S-01 的配套）。
 *
 * 为什么需要注册表而不是「一个通用 resume」：任务的可恢复性取决于**业务语义**，
 * 不是状态机——批量连写要重算剩余章、大纲批次要沿用 batchId、档案抽取要沿用 runId。
 * 一个通用 resume 只能把状态改回 running，然后什么也不发生（这正是原来的 bug）。
 *
 * 所以：只有显式注册了 resumer 的任务类型才允许 requeue；没注册的类型，
 * `resume` 直接返回 409 `E_TASK_NOT_RESUMABLE`（诚实报错胜过假动作）。
 *
 * 进程内单例：服务是单进程（ADR-07），每个任务类型一条 resumer；测试可用 `clear()` 重置。
 */
'use strict';

import type { TaskRecord } from '@novel/storage';

export type TaskResumer = (task: TaskRecord) => Promise<void>;

export interface TaskResumerRegistry {
  register(type: string, resumer: TaskResumer): void;
  get(type: string): TaskResumer | null;
  has(type: string): boolean;
  /** 已注册的类型（任务中心用来判断「继续」按钮是否该亮）。 */
  types(): string[];
  /** 测试用：清空。 */
  clear(): void;
}

export function createTaskResumerRegistry(): TaskResumerRegistry {
  const resumers = new Map<string, TaskResumer>();
  return {
    register(type, resumer) {
      resumers.set(type, resumer);
    },
    get(type) {
      return resumers.get(type) ?? null;
    },
    has(type) {
      return resumers.has(type);
    },
    types() {
      return [...resumers.keys()].sort();
    },
    clear() {
      resumers.clear();
    },
  };
}

/** 进程级注册表（chapter/authoring runtime 构造时注册，main 的派发器消费）。 */
export const taskResumers: TaskResumerRegistry = createTaskResumerRegistry();
