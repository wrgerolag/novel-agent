import type { NovelId, Result } from '@novel/shared-types';

/**
 * 业务规则与状态机（架构 §3.2：不含 IO；只允许依赖 shared-types）。
 *
 * 骨架期占位：canTransition() / applyEvent() / assertInvariant() /
 * AutonomyPolicy / BudgetPolicy 在 S1 领域层任务展开
 * （src/state-machines/*、src/policies/*、src/invariants.ts）。
 */

/** 状态机迁移结果（作品 / 章节 / 任务状态机的统一返回形状）。 */
export type TransitionResult<T> = Result<T>;

/** 业务对象主键（作品 / 章节 / 任务等同口径，避免跨层新建 id 类型）。 */
export type DomainId = NovelId;

export type { NovelId, Result };
