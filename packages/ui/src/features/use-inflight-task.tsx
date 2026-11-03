/**
 * 盯一个「可能在别处也在跑」的生成任务：登记放在模块作用域，所以切页再回来
 * （乃至整页刷新后靠批次的 `task_id`）都还显示「生成中」，而不是把按钮悄悄变回可点。
 *
 * 卸载只停轮询，**不停服务端任务**——这是作者敢「先去做别的」的前提。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { api, type TaskView } from '../api/client';
import {
  attachableTaskId,
  forgetInflightIfMatches,
  getInflight,
  rememberInflight,
  taskOutcome,
  taskProgressLine,
  type AttachableBatch,
} from '../lib/inflight-task';

const POLL_MS = 1500;

export interface InflightTaskView {
  /** 本面板这一格（key）是否有在跑的生成。 */
  readonly busy: boolean;
  readonly progress: string;
  readonly failure: string;
  /** 挂上任务：写进模块登记，之后每次重新挂载都跟着它。 */
  readonly attach: (taskId: string) => void;
  readonly dismissFailure: () => void;
}

export function useInflightTask(input: {
  readonly key: string;
  readonly batch: AttachableBatch | null;
  readonly onSettled: (outcome: 'done' | 'stopped', task: TaskView) => void | Promise<void>;
}): InflightTaskView {
  const { key, batch } = input;
  const settled = useRef(input.onSettled);
  settled.current = input.onSettled;
  // taskId 与它属于哪一格绑定：换层级/换作品时旧任务自动失效，不会把上一格的进度串过来。
  const [attached, setAttached] = useState<{ readonly key: string; readonly taskId: string | null }>(() => ({
    key,
    taskId: attachableTaskId(batch, getInflight(key)),
  }));
  const [progress, setProgress] = useState('');
  const [failure, setFailure] = useState('');
  const taskId = attached.key === key ? attached.taskId : null;

  useEffect(() => {
    if (attached.key !== key) {
      setAttached({ key, taskId: getInflight(key)?.taskId ?? null });
      setFailure('');
      return;
    }
    if (taskId !== null) return;
    const next = attachableTaskId(batch, getInflight(key));
    if (next !== null) setAttached({ key, taskId: next });
  }, [attached.key, batch, key, taskId]);

  useEffect(() => {
    if (taskId === null) {
      setProgress('');
      return;
    }
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async (): Promise<void> => {
      let task: TaskView | null = null;
      try {
        task = (await api.getTask(taskId)).task;
      } catch {
        task = null; // 服务端没应答不代表任务死了：下一轮再问
      }
      if (stop) return;
      if (task === null) {
        timer = setTimeout(() => void tick(), POLL_MS);
        return;
      }
      const outcome = taskOutcome(task);
      if (outcome.kind === 'live') {
        setProgress(taskProgressLine(task));
        timer = setTimeout(() => void tick(), POLL_MS);
        return;
      }
      forgetInflightIfMatches(key, taskId);
      setAttached((current) => (current.taskId === taskId ? { key: current.key, taskId: null } : current));
      if (outcome.kind === 'stopped') setFailure(outcome.reason);
      await settled.current(outcome.kind === 'done' ? 'done' : 'stopped', task);
    };
    void tick();
    return () => {
      stop = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [key, taskId]);

  const attach = useCallback(
    (nextTaskId: string): void => {
      rememberInflight(key, nextTaskId, Date.now());
      setFailure('');
      setAttached({ key, taskId: nextTaskId });
    },
    [key],
  );

  const dismissFailure = useCallback((): void => setFailure(''), []);

  return { busy: taskId !== null, progress, failure, attach, dismissFailure };
}
