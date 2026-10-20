/**
 * 章节状态机（PRD §9.3 逐条落地）。
 *
 * | 未生成 | 章纲确认 | 生成/编辑章纲 | 生成中 |
 * | 生成中 | 任务启动 | 取消/暂停 | 草稿 / 失败 |
 * | 草稿 | 生成完成 | 校验/修订/编辑/采纳/重生成 | 待审 / 生成中 |
 * | 待审 | 用户抽检 | 采纳/回退/编辑 | 已采纳 / 草稿 |
 * | 已采纳 | 用户确认 | 查看版本/回退/导出 | 草稿（回退时）|
 * | 失败 | 重试超限 | 重试/切换模型 | 生成中 |
 *
 * 两条硬约束：
 * - **禁止 已采纳 → 生成中**：必须先回退到草稿（ADR-12「禁止状态回跳」的显式反例）。
 * - **生成中 → 草稿 必须有 version_id**：没有落盘版本就宣称「生成完成」= 假绿（§9.1 守卫）。
 *
 * `cancel`（生成中 → 未生成）：架构 §9.3「abort 时该章不入库、step 回 pending」，
 * 章节必须回到未生成，否则会出现「有状态无正文」的孤儿章。
 */
'use strict';

import type { MachineDef, TransitionOutcome } from './types';
import { allowedEvents, transition } from './transition';

export const CHAPTER_STATES = [
  'planned',
  'generating',
  'draft',
  'review',
  'adopted',
  'failed',
] as const;
export type ChapterState = (typeof CHAPTER_STATES)[number];

export const CHAPTER_EVENTS = [
  'generate',
  'generation_done',
  'generation_failed',
  'cancel',
  'submit_review',
  'adopt',
  'reject',
  'regenerate',
  'rollback',
  'retry',
] as const;
export type ChapterEvent = (typeof CHAPTER_EVENTS)[number];

export const CHAPTER_MACHINE: MachineDef<ChapterState, ChapterEvent> = {
  name: 'chapters',
  initial: 'planned',
  states: CHAPTER_STATES,
  events: CHAPTER_EVENTS,
  transitions: {
    planned: { generate: 'generating' },
    generating: { generation_done: 'draft', generation_failed: 'failed', cancel: 'planned' },
    draft: { submit_review: 'review', adopt: 'adopted', regenerate: 'generating' },
    review: { adopt: 'adopted', reject: 'draft' },
    adopted: { rollback: 'draft' },
    failed: { retry: 'generating' },
  },
};

/** 章节守卫上下文。 */
export interface ChapterGuardContext {
  /** 本次转移落盘得到的版本 id（`chapter_versions.id`）；生成完成必须有。 */
  readonly versionId?: string | null;
}

export function checkChapterGuard(
  from: ChapterState,
  event: ChapterEvent,
  ctx: ChapterGuardContext = {},
): string | null {
  if (event === 'generation_done' && (ctx.versionId ?? '') === '') {
    return '缺少 version_id：生成完成必须先落盘版本';
  }
  if (from === 'adopted' && event === 'regenerate') {
    return '已采纳的章节不能直接重生成，必须先 rollback 到草稿';
  }
  return null;
}

export function transitionChapter(
  from: ChapterState,
  event: ChapterEvent,
  ctx: ChapterGuardContext = {},
): TransitionOutcome<ChapterState> {
  const base = transition(CHAPTER_MACHINE, from, event);
  if (!base.ok) return base;

  const guardFailure = checkChapterGuard(from, event, ctx);
  if (guardFailure !== null) {
    return {
      ok: false,
      code: 'E_STATE_CONFLICT',
      from,
      event,
      reason: 'guard',
      allowedEvents: allowedEvents(CHAPTER_MACHINE, from),
      message: `chapters：${from} → ${base.to} 被守卫拒绝（${guardFailure}）`,
    };
  }
  return base;
}
