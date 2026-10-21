/**
 * 预算策略单测（S2-API-02）：80%/100% 阈值、pause 阻断、记忆官单次上限。
 */
import { describe, expect, it } from 'vitest';

import {
  alertThresholds,
  DEFAULT_MEMORY_COST_CAP_MICRO,
  evaluateBudget,
  memoryCostCapDecision,
} from './budget';

describe('evaluateBudget', () => {
  it('未设预算（limit=0）不告警不阻断', () => {
    const state = evaluateBudget({ limitMicro: 0n, usedMicro: 999n, action: 'pause' });
    expect(state.level).toBe('ok');
    expect(state.blockNew).toBe(false);
    expect(state.pct).toBe(0);
  });

  it('79.9% → ok；80% → warn80；100% → warn100', () => {
    expect(evaluateBudget({ limitMicro: 1000n, usedMicro: 799n, action: 'warn' }).level).toBe('ok');
    const eighty = evaluateBudget({ limitMicro: 1000n, usedMicro: 800n, action: 'warn' });
    expect(eighty.level).toBe('warn80');
    expect(eighty.pct).toBe(80);
    expect(evaluateBudget({ limitMicro: 1000n, usedMicro: 1000n, action: 'warn' }).level).toBe(
      'warn100',
    );
    expect(evaluateBudget({ limitMicro: 1000n, usedMicro: 1500n, action: 'warn' }).pct).toBe(150);
  });

  it('action=pause 且预计将超 → 阻断；warn 永不阻断', () => {
    const pause = evaluateBudget({
      limitMicro: 1000n,
      usedMicro: 900n,
      action: 'pause',
      estimatedMicro: 200n,
    });
    expect(pause.blockNew).toBe(true);
    const warn = evaluateBudget({
      limitMicro: 1000n,
      usedMicro: 900n,
      action: 'warn',
      estimatedMicro: 200n,
    });
    expect(warn.blockNew).toBe(false);
    // 已超限但已有进度保留：blockNew 只影响「发起新任务」
    expect(
      evaluateBudget({ limitMicro: 1000n, usedMicro: 500n, action: 'pause', estimatedMicro: 500n })
        .blockNew,
    ).toBe(true);
  });

  it('阈值列表：100% 同时补发 80%（跳变场景）', () => {
    expect(alertThresholds(evaluateBudget({ limitMicro: 100n, usedMicro: 50n, action: 'warn' }))).toEqual([]);
    expect(alertThresholds(evaluateBudget({ limitMicro: 100n, usedMicro: 80n, action: 'warn' }))).toEqual([80]);
    expect(alertThresholds(evaluateBudget({ limitMicro: 100n, usedMicro: 101n, action: 'warn' }))).toEqual([
      80, 100,
    ]);
  });
});

describe('memoryCostCapDecision', () => {
  it('默认上限 0.30 元；等于上限仍允许', () => {
    expect(DEFAULT_MEMORY_COST_CAP_MICRO).toBe(300_000n);
    expect(memoryCostCapDecision({ estimatedMicro: 300_000n }).allowed).toBe(true);
  });

  it('超上限 → 不发请求，给降级码与提示', () => {
    const decision = memoryCostCapDecision({ estimatedMicro: 300_001n });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('E_MEMORY_DEGRADED');
    expect(decision.hint).toContain('每 5/10 章');
  });

  it('自定义上限 / cap=0 视为不限制', () => {
    expect(memoryCostCapDecision({ estimatedMicro: 500n, capMicro: 100n }).allowed).toBe(false);
    expect(memoryCostCapDecision({ estimatedMicro: 500n, capMicro: 0n }).allowed).toBe(true);
  });
});
