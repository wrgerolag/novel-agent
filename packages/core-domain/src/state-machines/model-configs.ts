/**
 * 模型配置状态机（PRD §9.5）。
 *
 * 未验证 →（测试连接）→ 已验证 → 已停用；已验证在 Key 修改后回到未验证。
 *
 * 守卫的实质：**Key 一改就必须回到未验证**——否则「已验证」是对旧 Key 的结论，
 * 会让「模型可用」变成一句假话（ADR-22 的角色绑定前置检查依赖这个状态）。
 */
'use strict';

import type { MachineDef, TransitionOutcome } from './types';
import { transition } from './transition';

export const MODEL_CONFIG_STATES = ['unverified', 'verified', 'disabled'] as const;
export type ModelConfigState = (typeof MODEL_CONFIG_STATES)[number];

export const MODEL_CONFIG_EVENTS = [
  'test_ok',
  'test_fail',
  'key_changed',
  'disable',
  'enable',
] as const;
export type ModelConfigEvent = (typeof MODEL_CONFIG_EVENTS)[number];

export const MODEL_CONFIG_MACHINE: MachineDef<ModelConfigState, ModelConfigEvent> = {
  name: 'model_configs',
  initial: 'unverified',
  states: MODEL_CONFIG_STATES,
  events: MODEL_CONFIG_EVENTS,
  transitions: {
    unverified: { test_ok: 'verified', test_fail: 'unverified', disable: 'disabled' },
    verified: { key_changed: 'unverified', test_fail: 'unverified', disable: 'disabled' },
    disabled: { enable: 'unverified' },
  },
};

export function transitionModelConfig(
  from: ModelConfigState,
  event: ModelConfigEvent,
): TransitionOutcome<ModelConfigState> {
  return transition(MODEL_CONFIG_MACHINE, from, event);
}
