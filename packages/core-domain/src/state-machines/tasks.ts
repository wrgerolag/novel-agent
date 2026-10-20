/**
 * 任务状态机（PRD §9.4 + 架构 §9.3）。
 *
 * 排队 → 执行中 →（暂停 ↔ 执行中）→ 已完成 / 失败；失败可重试回到执行中；
 * 应用重启后从执行中恢复或置为已暂停（不丢进度）。
 *
 * `cancelled` 是 PRD 表格之外、架构 §9.3「cancel() 在章边界停止」必需的终态：
 * 没有它，取消只能伪装成 failed/completed，会让「失败可重试」误伤已取消的任务。
 */
'use strict';

import type { MachineDef, TransitionOutcome } from './types';
import { transition } from './transition';

export const TASK_STATES = [
  'queued',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const TASK_EVENTS = ['start', 'pause', 'resume', 'complete', 'fail', 'retry', 'cancel'] as const;
export type TaskEvent = (typeof TASK_EVENTS)[number];

export const TASK_MACHINE: MachineDef<TaskState, TaskEvent> = {
  name: 'tasks',
  initial: 'queued',
  states: TASK_STATES,
  events: TASK_EVENTS,
  transitions: {
    queued: { start: 'running', cancel: 'cancelled' },
    running: { pause: 'paused', complete: 'completed', fail: 'failed', cancel: 'cancelled' },
    paused: { resume: 'running', cancel: 'cancelled' },
    failed: { retry: 'running', cancel: 'cancelled' },
    completed: {}, // 终态：禁止任何回跳
    cancelled: {},
  },
};

export function transitionTask(from: TaskState, event: TaskEvent): TransitionOutcome<TaskState> {
  return transition(TASK_MACHINE, from, event);
}
