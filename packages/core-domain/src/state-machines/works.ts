/**
 * 作品状态机（PRD §9.2 逐条落地）。
 *
 * | 草稿 | 新建 | 上传参考书/编辑/删除 | 规划中 / 已归档 |
 * | 规划中 | 档案生成完成 | 提需求/大纲/回退 | 创作中 / 草稿 |
 * | 创作中 | 章纲确认 | 生成/暂停/改纲/回退/导出 | 已完成 / 规划中 / 已归档 |
 * | 已完成 | 用户标记完成 | 导出/修订/重新打开 | 创作中 / 已归档 |
 * | 已归档 | 用户归档 | 恢复/删除 | 草稿 |
 *
 * 「暂停」不是状态：它是「创作中」的操作（暂停生成任务），作品仍是创作中。
 */
'use strict';

import type { MachineDef, TransitionOutcome } from './types';
import { allowedEvents, transition } from './transition';

export const WORK_STATES = ['draft', 'planning', 'writing', 'completed', 'archived'] as const;
export type WorkState = (typeof WORK_STATES)[number];

export const WORK_EVENTS = [
  'archive_confirmed',
  'outline_confirmed',
  'mark_completed',
  'reopen',
  'revert',
  'archive',
  'restore',
] as const;
export type WorkEvent = (typeof WORK_EVENTS)[number];

export const WORK_MACHINE: MachineDef<WorkState, WorkEvent> = {
  name: 'works',
  initial: 'draft',
  states: WORK_STATES,
  events: WORK_EVENTS,
  transitions: {
    draft: { archive_confirmed: 'planning', archive: 'archived' },
    planning: { outline_confirmed: 'writing', revert: 'draft', archive: 'archived' },
    writing: { mark_completed: 'completed', revert: 'planning', archive: 'archived' },
    completed: { reopen: 'writing', archive: 'archived' },
    archived: { restore: 'draft' },
  },
};

/** 守卫所需的上下文（由用例层查库后传入；领域层不做 IO）。 */
export interface WorkGuardContext {
  /** 档案是否已确认（`archives.status = 'confirmed'`）。 */
  readonly archiveConfirmed?: boolean;
  /** L2 章纲是否已确认（`outlines(level='L2').status = 'confirmed'`）。 */
  readonly l2Confirmed?: boolean;
  /** 活跃任务数（`tasks.status IN ('queued','running','paused')`）。 */
  readonly activeTaskCount?: number;
}

/** 返回守卫失败原因（null = 通过）；架构 §9.1「关键迁移与守卫」列。 */
export function checkWorkGuard(
  from: WorkState,
  event: WorkEvent,
  ctx: WorkGuardContext = {},
): string | null {
  if (from === 'draft' && event === 'archive_confirmed' && ctx.archiveConfirmed !== true) {
    return '档案未确认（archives.status 必须为 confirmed）';
  }
  if (from === 'planning' && event === 'outline_confirmed' && ctx.l2Confirmed !== true) {
    return 'L2 章纲未确认（outlines.level=L2 必须为 confirmed）';
  }
  if (event === 'archive' && (ctx.activeTaskCount ?? 0) > 0) {
    return `存在 ${String(ctx.activeTaskCount)} 个活跃任务，不允许归档`;
  }
  return null;
}

/** 作品转移（转移表 + 守卫一起判定）。 */
export function transitionWork(
  from: WorkState,
  event: WorkEvent,
  ctx: WorkGuardContext = {},
): TransitionOutcome<WorkState> {
  const base = transition(WORK_MACHINE, from, event);
  if (!base.ok) return base;

  const guardFailure = checkWorkGuard(from, event, ctx);
  if (guardFailure !== null) {
    return {
      ok: false,
      code: 'E_STATE_CONFLICT',
      from,
      event,
      reason: 'guard',
      allowedEvents: allowedEvents(WORK_MACHINE, from),
      message: `works：${from} → ${base.to} 被守卫拒绝（${guardFailure}）`,
    };
  }
  return base;
}
