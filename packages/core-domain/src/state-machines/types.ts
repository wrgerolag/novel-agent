/**
 * 状态机公共类型（架构 ADR-12 / §9.1：`core-domain` 不含 IO，只依赖 shared-types）。
 *
 * 形式与 ADR-12 一致：`Record<状态, Partial<Record<事件, 状态>>>` 显式转移表。
 * **非法转移一律返回 `E_STATE_CONFLICT`（HTTP 409）**，与 §6.1 错误码表对齐。
 */
'use strict';

/** 一张状态机（转移表是唯一事实源）。 */
export interface MachineDef<S extends string = string, E extends string = string> {
  /** 机器名（错误信息与埋点用，如 'works'）。 */
  readonly name: string;
  /** 初始状态。 */
  readonly initial: S;
  /** 全部合法状态（顺序即文档顺序）。 */
  readonly states: readonly S[];
  /** 全部合法事件。 */
  readonly events: readonly E[];
  /** 转移表：`transitions[from][event] = to`，缺失即非法。 */
  readonly transitions: Readonly<Record<S, Partial<Record<E, S>>>>;
}

/** 业务错误码（§6.1：状态机拒绝转移 / row_version 冲突同码）。 */
export const STATE_CONFLICT_CODE = 'E_STATE_CONFLICT' as const;

/** 拒绝原因分类（测试按类覆盖：未知状态 / 未知事件 / 非法转移 / 守卫不满足）。 */
export type TransitionRejection =
  | 'unknown_state'
  | 'unknown_event'
  | 'illegal_transition'
  | 'guard';

/** 允许的转移。 */
export interface TransitionSuccess<S extends string> {
  readonly ok: true;
  readonly from: S;
  readonly event: string;
  readonly to: S;
}

/** 被拒绝的转移（结构化，便于路由层直接映射 409 + 提示可做动作）。 */
export interface TransitionFailure {
  readonly ok: false;
  readonly code: typeof STATE_CONFLICT_CODE;
  readonly from: string;
  readonly event: string;
  readonly reason: TransitionRejection;
  readonly allowedEvents: readonly string[];
  readonly message: string;
}

export type TransitionOutcome<S extends string> = TransitionSuccess<S> | TransitionFailure;
