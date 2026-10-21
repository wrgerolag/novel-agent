/**
 * 预算策略（S2-API-02；PRD FR-14 / EX-18；架构 §11「前置检查」）。
 *
 * 纯函数，不碰数据库：判定阈值与动作，写库/发事件由 server 的 BudgetGuard 完成。
 * 口径：
 * - 80% 告警、100% 告警各**一次**（幂等由 budgets.alert_80_sent / alert_100_sent 保证）；
 * - `action=pause` 且 `used ≥ limit` → 拒绝发起新任务（**不取消正在跑的章**，保留进度）；
 * - `limitMicro = 0` 视为未设预算（不告警、不阻断）；
 * - 记忆官单次上限独立于作品预算（默认 0.30 元）：估算超限 → 不发请求，直接降级。
 */
'use strict';

export type BudgetAction = 'warn' | 'pause';
export type BudgetLevel = 'ok' | 'warn80' | 'warn100';

/** 默认记忆官单次成本上限：0.30 元。 */
export const DEFAULT_MEMORY_COST_CAP_MICRO = 300_000n;
export const BUDGET_WARN_RATIO = 0.8;

export interface BudgetSnapshot {
  readonly limitMicro: bigint;
  readonly usedMicro: bigint;
  /** 已用百分比（0–∞，保留 2 位）；limit=0 时为 0。 */
  readonly pct: number;
  readonly level: BudgetLevel;
  /** true = 拒绝发起新任务。 */
  readonly blockNew: boolean;
}

export function evaluateBudget(input: {
  readonly limitMicro: bigint;
  readonly usedMicro: bigint;
  readonly action: BudgetAction;
  /** 本章预估成本：只有 action=pause 时参与「预计将超」判定。 */
  readonly estimatedMicro?: bigint;
}): BudgetSnapshot {
  const limitMicro = input.limitMicro < 0n ? 0n : input.limitMicro;
  const usedMicro = input.usedMicro < 0n ? 0n : input.usedMicro;
  if (limitMicro === 0n) {
    return { limitMicro, usedMicro, pct: 0, level: 'ok', blockNew: false };
  }
  const pct = Number((usedMicro * 10_000n) / limitMicro) / 100;
  const level: BudgetLevel = usedMicro >= limitMicro ? 'warn100' : usedMicro * 10n >= limitMicro * 8n ? 'warn80' : 'ok';
  const projected = usedMicro + (input.estimatedMicro ?? 0n);
  const blockNew = input.action === 'pause' && projected >= limitMicro;
  return { limitMicro, usedMicro, pct, level, blockNew };
}

/** 本轮应发送的告警阈值（调用方逐个 markAlert 幂等置位）。 */
export function alertThresholds(snapshot: BudgetSnapshot): readonly (80 | 100)[] {
  if (snapshot.level === 'warn100') return [80, 100];
  if (snapshot.level === 'warn80') return [80];
  return [];
}

/**
 * 记忆官单次成本闸门：估算超上限 → 不发请求，降级为 `E_MEMORY_DEGRADED`。
 * 返回 `hint` 直接进 SSE warning（UI 提示「切 checkpoint 可降低费用」）。
 */
export function memoryCostCapDecision(input: {
  readonly estimatedMicro: bigint;
  readonly capMicro?: bigint;
}): { readonly allowed: boolean; readonly code?: 'E_MEMORY_DEGRADED'; readonly hint?: string } {
  const cap = input.capMicro ?? DEFAULT_MEMORY_COST_CAP_MICRO;
  if (cap <= 0n || input.estimatedMicro <= cap) return { allowed: true };
  return {
    allowed: false,
    code: 'E_MEMORY_DEGRADED',
    hint: `本次记忆调用预估 ${(Number(input.estimatedMicro) / 1e6).toFixed(2)} 元，超过单次上限 ${(Number(cap) / 1e6).toFixed(2)} 元；已改用本地上下文。切换到「每 5/10 章」可降低费用`,
  };
}
