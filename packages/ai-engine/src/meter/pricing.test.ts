/**
 * 计价单测（S2-API-02）：bigint 四舍五入、缓存命中价、峰谷窗口、跨零点。
 */
import { describe, expect, it } from 'vitest';

import { computeCostMicro, estimateCostMicro, multiplierAt, priceRuleFromRow } from './pricing';

const RULE = { inputPer1mMicro: 1_000_000n, outputPer1mMicro: 2_000_000n };

describe('computeCostMicro', () => {
  it('基础计费：输入 + 输出分别按每百万单价', () => {
    expect(computeCostMicro({ tokensIn: 500_000, tokensOut: 100_000, rule: RULE })).toBe(700_000n);
  });

  it('缓存命中价低于未命中价；缺省时按未命中价（保守上界）', () => {
    const withHit = { ...RULE, cacheHitInputPer1mMicro: 200_000n };
    expect(
      computeCostMicro({ tokensIn: 1_000_000, tokensOut: 0, cacheHitInputTokens: 600_000, rule: withHit }),
    ).toBe(520_000n);
    expect(
      computeCostMicro({ tokensIn: 1_000_000, tokensOut: 0, cacheHitInputTokens: 600_000, rule: RULE }),
    ).toBe(1_000_000n);
  });

  it('四舍五入到微元（0.5 进位）', () => {
    const half = { inputPer1mMicro: 500_000n, outputPer1mMicro: 0n };
    expect(computeCostMicro({ tokensIn: 1, tokensOut: 0, rule: half })).toBe(1n);
    expect(computeCostMicro({ tokensIn: 0, tokensOut: 0, rule: half })).toBe(0n);
  });

  it('峰谷倍率：高峰 ×2，窗口外按默认', () => {
    const peakRule = {
      ...RULE,
      windows: [{ days: [3], start: '09:00', end: '12:00', multiplier: 2 }],
    };
    const peak = new Date(2026, 9, 21, 10, 0); // 2026-10-21 周三 10:00（本地时区）
    const off = new Date(2026, 9, 21, 22, 0);
    expect(multiplierAt(peakRule, peak)).toBe(2);
    expect(multiplierAt(peakRule, off)).toBe(1);
    expect(computeCostMicro({ tokensIn: 500_000, tokensOut: 0, rule: peakRule, at: peak })).toBe(
      1_000_000n,
    );
  });

  it('跨零点窗口（23:00–01:00）在 00:30 命中', () => {
    const rule = { ...RULE, windows: [{ start: '23:00', end: '01:00', multiplier: 0.5 }] };
    expect(multiplierAt(rule, new Date(2026, 9, 21, 0, 30))).toBe(0.5);
    expect(multiplierAt(rule, new Date(2026, 9, 21, 23, 59))).toBe(0.5);
    expect(multiplierAt(rule, new Date(2026, 9, 21, 12, 0))).toBe(1);
  });

  it('缓存命中 token 不允许超过输入 token', () => {
    const withHit = { ...RULE, cacheHitInputPer1mMicro: 0n };
    expect(
      computeCostMicro({ tokensIn: 1_000_000, tokensOut: 0, cacheHitInputTokens: 5_000_000, rule: withHit }),
    ).toBe(0n);
  });
});

describe('estimateCostMicro / priceRuleFromRow', () => {
  it('估算 = 上下文 token × 输入价 + 输出 token × 输出价', () => {
    expect(
      estimateCostMicro({ contextTokens: 100_000, outputTokens: 5_000, rule: RULE }),
    ).toBe(110_000n);
  });

  it('DB 行（字符串 bigint）转规则', () => {
    const rule = priceRuleFromRow({
      inputPer1mMicro: '2000000',
      outputPer1mMicro: '8000000',
      cacheHitInputPer1mMicro: '500000',
      peakMultiplier: '2.000',
      windows: [{ days: [1], start: '09:00', end: '12:00', multiplier: 2 }],
    });
    expect(rule.inputPer1mMicro).toBe(2_000_000n);
    expect(rule.cacheHitInputPer1mMicro).toBe(500_000n);
    expect(rule.defaultMultiplier).toBe(2);
    expect(rule.windows).toHaveLength(1);
  });
});
