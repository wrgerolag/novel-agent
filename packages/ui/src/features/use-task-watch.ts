/**
 * 盯一个已知任务 id 到落定（批量连写、抽取、巡检这类「任务本身就是进度载体」的场景）。
 *
 * 为什么不是复用 `useInflightTask`：那个 hook 的输入是**批次行**（`{id, taskId}`，
 * 大纲候选/档案抽取都有批次表），而批量连写只有 `tasks` 行，没有批次行可挂。
 * 工作台此前于是退化成「一次性 listTasks 读一遍」——服务端在写第 8 章，界面还停在
 * `3/30 章 · 在写`，切页回来也一样；这就是审查里那条「批量进度冻结」。
 *
 * 三条硬口径：
 * 1. 只有活跃状态才继续排下一次，落定即停表（不然每两秒白打一次接口）；
 * 2. 落定回调只触发一次（`settledRef`），避免父组件在回调里 setState 后又被自己唤醒；
 * 3. 读失败不停摆：保持上一次读数并继续下一轮，任务还在服务端跑，界面不该假装它结束了。
 */
'use strict';

import { useEffect, useRef, useState } from 'react';
import { isLiveTaskStatus } from '@novel/shared-types';
import { api, type TaskView } from '../api/client';

const TASK_WATCH_MS = 2000;

/** 返回该任务的最新读数；`taskId` 为空时返回 null（不轮询）。 */
export function useTaskWatch(taskId: string | null, onSettled?: (task: TaskView) => void): TaskView | null {
  const [task, setTask] = useState<TaskView | null>(null);
  const settledRef = useRef(false);
  const settledCallbackRef = useRef(onSettled);
  settledCallbackRef.current = onSettled;

  useEffect(() => {
    setTask(null);
    settledRef.current = false;
    if (taskId === null) return;

    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** 本轮读到的任务：闭包里的 `task` state 在同一次 async 里不会更新，落定回调必须拿这个。 */
    let latest: TaskView | null = null;

    const tick = async (): Promise<void> => {
      let settled = false;
      try {
        const detail = await api.getTask(taskId);
        if (stop) return;
        latest = detail.task;
        setTask(detail.task);
        settled = !isLiveTaskStatus(detail.task.status);
      } catch {
        // 服务暂时读不到就当「还在跑」，下一轮再试：这里报失败会把仍在进行的任务说成断了
        settled = false;
      }
      if (stop) return;
      if (settled && !settledRef.current) {
        settledRef.current = true;
        if (latest !== null) settledCallbackRef.current?.(latest);
        return;
      }
      if (settledRef.current) return;
      timer = setTimeout(() => void tick(), TASK_WATCH_MS);
    };

    void tick();
    return () => {
      stop = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [taskId]);

  return task;
}
