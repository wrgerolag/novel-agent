/**
 * 转移执行器（ADR-12：转移表 + 统一错误）。
 *
 * 设计取舍：**默认返回结构化结果而不是抛异常**——路由层需要把「可做哪些动作」一起回给 UI
 * （`allowedEvents`），抛异常会把这份信息压成一句 message。需要 fail-fast 的地方用 `assertTransition`。
 */
'use strict';

import {
  STATE_CONFLICT_CODE,
  type MachineDef,
  type TransitionFailure,
  type TransitionOutcome,
} from './types';

/** 某状态允许的事件（保持事件声明顺序，UI 渲染动作按钮时稳定）。 */
export function allowedEvents<S extends string, E extends string>(
  machine: MachineDef<S, E>,
  from: S,
): E[] {
  const row = machine.transitions[from];
  if (row === undefined) return [];
  return machine.events.filter((event) => row[event] !== undefined);
}

/** 从状态机取目标状态（不存在则 undefined）。 */
export function nextState<S extends string, E extends string>(
  machine: MachineDef<S, E>,
  from: S,
  event: E,
): S | undefined {
  return machine.transitions[from]?.[event];
}

/** 是否允许转移。 */
export function canTransition<S extends string, E extends string>(
  machine: MachineDef<S, E>,
  from: S,
  event: E,
): boolean {
  return nextState(machine, from, event) !== undefined;
}

/** 执行转移（返回结构化结果，不抛）。 */
export function transition<S extends string, E extends string>(
  machine: MachineDef<S, E>,
  from: S,
  event: E,
): TransitionOutcome<S> {
  const stateKnown = (machine.states as readonly string[]).includes(from);
  const eventKnown = (machine.events as readonly string[]).includes(event);

  if (!stateKnown) {
    return reject(machine, from, event, 'unknown_state', []);
  }
  if (!eventKnown) {
    return reject(machine, from, event, 'unknown_event', allowedEvents(machine, from));
  }
  const to = nextState(machine, from, event);
  if (to === undefined) {
    return reject(machine, from, event, 'illegal_transition', allowedEvents(machine, from));
  }
  return { ok: true, from, event, to };
}

function reject<S extends string, E extends string>(
  machine: MachineDef<S, E>,
  from: S,
  event: E,
  reason: TransitionFailure['reason'],
  allowed: readonly string[],
): TransitionFailure {
  const hints =
    allowed.length === 0 ? '当前状态不接受任何事件' : `可执行：${allowed.join(' / ')}`;
  return {
    ok: false,
    code: STATE_CONFLICT_CODE,
    from,
    event,
    reason,
    allowedEvents: allowed,
    message: `${machine.name}：${from} 不接受事件 ${event}（${reason}）；${hints}`,
  };
}

/** 状态机拒绝转移（HTTP 409，与仓库层 row_version 冲突同码）。 */
export class StateTransitionError extends Error {
  readonly code = STATE_CONFLICT_CODE;
  readonly httpStatus = 409;

  constructor(readonly detail: TransitionFailure) {
    super(detail.message);
    this.name = 'StateTransitionError';
  }
}

/** fail-fast 版：允许则返回目标状态，否则抛 StateTransitionError。 */
export function assertTransition<S extends string, E extends string>(
  machine: MachineDef<S, E>,
  from: S,
  event: E,
): S {
  const outcome = transition(machine, from, event);
  if (!outcome.ok) throw new StateTransitionError(outcome);
  return outcome.to;
}
