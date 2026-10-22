import type { NovelId, Result } from '@novel/shared-types';

/**
 * 业务规则与状态机（架构 §3.2：不含 IO；只允许依赖 shared-types）。
 *
 * 四张状态机见 `state-machines/`（PRD §9.2–9.5 / 架构 §9.1）。
 * `AutonomyPolicy` / `BudgetPolicy` / `assertInvariant()` 在 S1 后续任务展开。
 */

/** 状态机迁移结果（作品 / 章节 / 任务状态机的统一返回形状）。 */
export type TransitionResult<T> = Result<T>;

/** 业务对象主键（作品 / 章节 / 任务等同口径，避免跨层新建 id 类型）。 */
export type DomainId = NovelId;

// ── 状态机（S1-DATA-02） ──
export {
  allowedEvents,
  assertTransition,
  canTransition,
  checkChapterGuard,
  checkWorkGuard,
  CHAPTER_EVENTS,
  CHAPTER_MACHINE,
  CHAPTER_STATES,
  MODEL_CONFIG_EVENTS,
  MODEL_CONFIG_MACHINE,
  MODEL_CONFIG_STATES,
  nextState,
  STATE_CONFLICT_CODE,
  StateTransitionError,
  TASK_EVENTS,
  TASK_MACHINE,
  TASK_STATES,
  transition,
  transitionChapter,
  transitionModelConfig,
  transitionTask,
  transitionWork,
  WORK_EVENTS,
  WORK_MACHINE,
  WORK_STATES,
} from './state-machines';
export type {
  ChapterEvent,
  ChapterGuardContext,
  ChapterState,
  MachineDef,
  ModelConfigEvent,
  ModelConfigState,
  TaskEvent,
  TaskState,
  TransitionFailure,
  TransitionOutcome,
  TransitionRejection,
  TransitionSuccess,
  WorkEvent,
  WorkGuardContext,
  WorkState,
} from './state-machines';

export type { NovelId, Result };
// ── 修改率统计（S2-UI-01 / FR-09） ──
export { computeDiffStats, DIFF_STATS_ALGORITHM, originForRatio, splitSegments } from './diff-stats';
export type { DiffStats } from './diff-stats';
