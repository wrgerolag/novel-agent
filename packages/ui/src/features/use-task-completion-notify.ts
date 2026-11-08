/**
 * 后台任务完成的全局提醒。
 *
 * 此前任务完成只在任务中心抽屉打开时才被看见（开抽屉才轮询），
 * 作者在别的页写作时，长任务（档案抽取/大纲候选/批量生成）跑完没有任何告知。
 * 这里在 App 层盯一双眼：任务从活跃态转入完成/失败时发 toast；
 * 取消是作者自己点的，不再打扰；首次加载只记基线，不重播历史。
 * 环回本地服务，5 秒一轮的开销可以忽略。
 */
'use strict';

import { useEffect, useRef } from 'react';
import { LIVE_TASK_STATUSES } from '@novel/shared-types';
import { api, type TaskView } from '../api/client';

const TASK_POLL_MS = 5000;
/** 活跃判定与角标/轮询同一口径（shared-types 的 LIVE_TASK_STATUSES）。 */
const ACTIVE_STATUSES = new Set<string>(LIVE_TASK_STATUSES);

export type TaskNotifyFn = (title: string, message?: string, variant?: 'success' | 'error') => void;

export function useTaskCompletionNotify(workId: string, notify: TaskNotifyFn): void {
  const seen = useRef<ReadonlyMap<string, string>>(new Map());
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    if (workId === '') return undefined;
    seen.current = new Map();
    const check = async (): Promise<void> => {
      try {
        const result = await api.listTasks(workId);
        const next = new Map<string, string>();
        for (const task of result.items as readonly TaskView[]) {
          const prev = seen.current.get(task.id);
          if (prev !== undefined && ACTIVE_STATUSES.has(prev) && !ACTIVE_STATUSES.has(task.status)) {
            if (task.status === 'completed') {
              notifyRef.current(
                '任务完成',
                `${task.type} · 进度 ${String(task.doneUnits)}/${String(task.totalUnits)}；可在任务中心回看`,
              );
            } else if (task.status === 'failed') {
              notifyRef.current(
                '任务失败',
                `${task.type} · ${task.errorCode ?? '未知错误'}；可在任务中心重试`,
                'error',
              );
            }
          }
          next.set(task.id, task.status);
        }
        seen.current = next;
      } catch {
        // 服务暂时不可达：保留上一份状态，恢复后接着对比，不刷屏
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), TASK_POLL_MS);
    return () => window.clearInterval(timer);
  }, [workId]);
}
