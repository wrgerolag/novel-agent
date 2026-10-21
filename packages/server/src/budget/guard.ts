/**
 * 预算闸门（S2-API-02；PRD FR-14 / EX-18）。
 *
 * 三个职责，全部以 `usage_ledger` 为唯一数据源：
 * 1. `snapshot` —— 读用量 + 预算，算出百分比/等级（纯计算在 `@novel/ai-engine` 的 `evaluateBudget`）；
 * 2. `assertCanStart` —— `action=pause` 且预计将超 → 409 `E_BUDGET_EXCEEDED`（**不取消正在跑的章**）；
 * 3. `recordAlerts` —— 80%/100% 各告警一次：`budgets.alert_*_sent` 原子置位，抢到才写 `events` + 日志。
 *
 * 幂等性依赖 `UPDATE ... WHERE alert_x_sent = false RETURNING`：并发请求只有一个能拿到行。
 */
'use strict';

import {
  alertThresholds,
  evaluateBudget,
  type BudgetAction,
  type BudgetLevel,
  type BudgetSnapshot,
} from '@novel/ai-engine';
import type { PgPool, RepositorySet } from '@novel/storage';

import { ApiError } from '../api/errors';
import type { Logger } from '../logger';

export interface BudgetState extends BudgetSnapshot {
  readonly action: BudgetAction;
  readonly hasBudget: boolean;
  readonly alert80Sent: boolean;
  readonly alert100Sent: boolean;
}

export interface BudgetAlert {
  readonly threshold: 80 | 100;
  readonly workId: string;
  readonly usedMicro: bigint;
  readonly limitMicro: bigint;
  readonly pct: number;
  readonly action: BudgetAction;
}

export interface BudgetGuard {
  snapshot(workId: string, estimatedMicro?: bigint): Promise<BudgetState>;
  /** 发起新任务前的门禁（抛 409 E_BUDGET_EXCEEDED）。 */
  assertCanStart(workId: string, input?: { estimatedMicro?: bigint; unitLabel?: string }): Promise<BudgetState>;
  /** 记账后调用：返回**本次首次触发**的告警（重复调用返回空数组）。 */
  recordAlerts(workId: string): Promise<readonly BudgetAlert[]>;
  /** 记忆官单次成本上限（独立于作品预算；AI-06 使用）。 */
  memoryCostCapMicro(): bigint;
}

export interface BudgetGuardOptions {
  readonly repos: RepositorySet;
  readonly pool?: PgPool | null;
  readonly logger?: Logger;
  /** 记忆官单次上限（默认 0.30 元 = 300000 微元）。 */
  readonly memoryCostCapMicro?: bigint;
}

const DEFAULT_MEMORY_CAP = 300_000n;

export function createBudgetGuard(options: BudgetGuardOptions): BudgetGuard {
  const { repos } = options;

  async function snapshot(workId: string, estimatedMicro?: bigint): Promise<BudgetState> {
    const [budget, usedMicro] = await Promise.all([
      repos.budgets.get(workId),
      repos.usage.sumCostMicro(workId),
    ]);
    if (budget === null) {
      return {
        limitMicro: 0n,
        usedMicro,
        pct: 0,
        level: 'ok',
        blockNew: false,
        action: 'warn',
        hasBudget: false,
        alert80Sent: false,
        alert100Sent: false,
      };
    }
    const evaluated = evaluateBudget({
      limitMicro: budget.limitMicro,
      usedMicro,
      action: budget.action,
      ...(estimatedMicro === undefined ? {} : { estimatedMicro }),
    });
    return {
      ...evaluated,
      action: budget.action,
      hasBudget: true,
      alert80Sent: budget.alert80Sent,
      alert100Sent: budget.alert100Sent,
    };
  }

  async function assertCanStart(
    workId: string,
    input?: { estimatedMicro?: bigint; unitLabel?: string },
  ): Promise<BudgetState> {
    const state = await snapshot(workId, input?.estimatedMicro);
    if (!state.blockNew) return state;
    throw new ApiError(
      409,
      'E_BUDGET_EXCEEDED',
      `作品预算已用尽（${state.pct.toFixed(1)}%），已按「暂停」策略停止发起新任务；已完成章节与进度已保留`,
      {
        limitMicro: state.limitMicro.toString(),
        usedMicro: state.usedMicro.toString(),
        pct: state.pct,
        action: state.action,
        ...(input?.unitLabel === undefined ? {} : { unit: input.unitLabel }),
        nextAction: '提高预算或把超限动作改为「仅告警」后继续',
        actionUrl: '/settings/budget',
      },
    );
  }

  async function recordAlerts(workId: string): Promise<readonly BudgetAlert[]> {
    const state = await snapshot(workId);
    const thresholds = alertThresholds(state);
    if (thresholds.length === 0) return [];
    const fired: BudgetAlert[] = [];
    for (const threshold of thresholds) {
      const first = await repos.budgets.markAlert(workId, threshold);
      if (!first) continue;
      fired.push({
        threshold,
        workId,
        usedMicro: state.usedMicro,
        limitMicro: state.limitMicro,
        pct: state.pct,
        action: state.action,
      });
      options.logger?.warn('预算告警', {
        workId,
        threshold,
        usedMicro: state.usedMicro.toString(),
        limitMicro: state.limitMicro.toString(),
        pct: state.pct,
      });
    }
    if (fired.length > 0 && options.pool !== undefined && options.pool !== null) {
      // 埋点/审计：events 表是只追加事实表，失败不影响主链路。
      await options.pool
        .query(
          `INSERT INTO events (name, work_id, props_json) VALUES ('budget_alert', $1, $2::jsonb)`,
          [
            workId,
            JSON.stringify({
              thresholds: fired.map((alert) => alert.threshold),
              usedMicro: state.usedMicro.toString(),
              limitMicro: state.limitMicro.toString(),
              pct: state.pct,
              action: state.action,
            }),
          ],
        )
        .catch(() => undefined);
    }
    return fired;
  }

  return {
    snapshot,
    assertCanStart,
    recordAlerts,
    memoryCostCapMicro: () => options.memoryCostCapMicro ?? DEFAULT_MEMORY_CAP,
  };
}

/** 对外展示用的预算视图（微元转字符串，避免 JSON 精度问题）。 */
export function budgetView(state: BudgetState): Record<string, unknown> {
  return {
    hasBudget: state.hasBudget,
    limitMicro: state.limitMicro.toString(),
    usedMicro: state.usedMicro.toString(),
    pct: state.pct,
    level: state.level satisfies BudgetLevel,
    action: state.action,
    blockNew: state.blockNew,
    alert80Sent: state.alert80Sent,
    alert100Sent: state.alert100Sent,
  };
}
