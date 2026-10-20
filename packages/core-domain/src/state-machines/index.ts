/**
 * 四张状态机（PRD §9.2–9.5 / 架构 §9.1）。
 */
'use strict';

export { CHAPTER_EVENTS, CHAPTER_MACHINE, CHAPTER_STATES, checkChapterGuard, transitionChapter } from './chapters';
export type { ChapterEvent, ChapterGuardContext, ChapterState } from './chapters';

export { MODEL_CONFIG_EVENTS, MODEL_CONFIG_MACHINE, MODEL_CONFIG_STATES, transitionModelConfig } from './model-configs';
export type { ModelConfigEvent, ModelConfigState } from './model-configs';

export { TASK_EVENTS, TASK_MACHINE, TASK_STATES, transitionTask } from './tasks';
export type { TaskEvent, TaskState } from './tasks';

export { checkWorkGuard, transitionWork, WORK_EVENTS, WORK_MACHINE, WORK_STATES } from './works';
export type { WorkEvent, WorkGuardContext, WorkState } from './works';

export { allowedEvents, assertTransition, canTransition, nextState, StateTransitionError, transition } from './transition';
export {
  STATE_CONFLICT_CODE,
} from './types';
export type {
  MachineDef,
  TransitionFailure,
  TransitionOutcome,
  TransitionRejection,
  TransitionSuccess,
} from './types';
