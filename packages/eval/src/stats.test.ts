/**
 * 统计函数单测（S1-QA-03 验收）：
 * - wilson(60,100) ≈ [0.5020, 0.6906]
 * - mcnemar(10,2) ≈ 0.0386
 * - bootstrap 固定 seed=42 / 2000 次可复现
 */
import { describe, expect, it } from 'vitest';
import { bootstrapMean, mcnemarExact, wilson } from './stats';

describe('Wilson 区间', () => {
  it('60/100 与附录 H 参考值一致', () => {
    const result = wilson(60, 100);
    expect(result.p).toBeCloseTo(0.6, 10);
    expect(result.low).toBeCloseTo(0.5020, 3);
    expect(result.high).toBeCloseTo(0.6906, 3);
  });

  it('0/10 与 10/10 不越界', () => {
    expect(wilson(0, 10).low).toBe(0);
    expect(wilson(10, 10).high).toBeCloseTo(1, 12);
  });

  it('非法输入显式报错', () => {
    expect(() => wilson(5, 0)).toThrow();
    expect(() => wilson(11, 10)).toThrow();
    expect(() => wilson(-1, 10)).toThrow();
  });
});

describe('McNemar 精确检验', () => {
  it('b=10,c=2 的双侧 p ≈ 0.0386', () => {
    const result = mcnemarExact(10, 2);
    expect(result.p).toBeCloseTo(0.0386, 3);
    expect(result.discordant).toBe(12);
  });

  it('对称：b/c 互换 p 不变', () => {
    expect(mcnemarExact(2, 10).p).toBeCloseTo(mcnemarExact(10, 2).p, 12);
  });

  it('无不一致对时 p=1', () => {
    expect(mcnemarExact(0, 0).p).toBe(1);
  });
});

describe('Bootstrap 均值区间', () => {
  const samples = [12, 15, 18, 20, 22, 25, 30, 35];

  it('固定 seed=42 / 2000 次：结果确定且可复现', () => {
    const first = bootstrapMean(samples, { seed: 42, iterations: 2000 });
    const second = bootstrapMean(samples, { seed: 42, iterations: 2000 });
    expect(first).toEqual(second);
    expect(first.iterations).toBe(2000);
    expect(first.seed).toBe(42);
    expect(first.mean).toBeCloseTo(22.125, 6);
    expect(first.low).toBeLessThanOrEqual(first.mean);
    expect(first.high).toBeGreaterThanOrEqual(first.mean);
  });

  it('不同 seed 结果不同（但都包含样本均值附近）', () => {
    const a = bootstrapMean(samples, { seed: 42 });
    const b = bootstrapMean(samples, { seed: 43 });
    expect(a.low).not.toBe(b.low);
    expect(Math.abs(a.mean - 22.125)).toBeLessThan(1e-9);
  });

  it('样本为空 / 含 NaN 时显式报错', () => {
    expect(() => bootstrapMean([])).toThrow();
    expect(() => bootstrapMean([1, Number.NaN])).toThrow();
  });
});
