/**
 * 统计函数（S1-QA-03 / 附录 H.2）。
 *
 * 三条口径：
 * - **Wilson 区间**：比例型指标的 95% CI（盲评、档案准确率、大纲可用率共用）；
 * - **McNemar 精确检验**：同一批样本两次运行（提示词/模型变更）的二分类对比；
 * - **Bootstrap**：连续指标（时延、密度、成本）的重采样 CI，固定 seed 保证可复现。
 *
 * 只依赖标准库；所有函数对非法输入显式抛错，不静默返回 NaN。
 */
'use strict';

/** 标准正态 95% 双侧分位数（与附录 H 的参考值一致）。 */
export const Z_95 = 1.959963984540054;

export interface Interval {
  readonly low: number;
  readonly high: number;
}

export interface ProportionEstimate extends Interval {
  readonly successes: number;
  readonly n: number;
  readonly p: number;
}

function assertCount(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} 必须是非负数：${String(value)}`);
}

/**
 * Wilson 得分区间。
 * `wilson(60,100)` ≈ [0.5020, 0.6906]（附录 H 参考值）。
 */
export function wilson(successes: number, n: number, z: number = Z_95): ProportionEstimate {
  assertCount(successes, 'successes');
  if (!Number.isInteger(n) || n <= 0) throw new Error(`n 必须是正整数：${String(n)}`);
  if (successes > n) throw new Error(`successes(${String(successes)}) 不能大于 n(${String(n)})`);
  if (!Number.isFinite(z) || z <= 0) throw new Error(`z 必须是正数：${String(z)}`);

  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return {
    successes,
    n,
    p,
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

/** 组合数（对数版防溢出，n ≤ 2000 足够本项目的样本量）。 */
function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return Number.NEGATIVE_INFINITY;
  const m = Math.min(k, n - k);
  let sum = 0;
  for (let i = 1; i <= m; i += 1) {
    sum += Math.log(n - m + i) - Math.log(i);
  }
  return sum;
}

export interface McNemarResult {
  readonly b: number;
  readonly c: number;
  /** 双侧精确 p 值（二项分布，p=0.5）。 */
  readonly p: number;
  /** 不一致对总数 b+c。 */
  readonly discordant: number;
}

/**
 * McNemar **精确**检验（双侧）。
 * `mcnemarExact(10, 2)` ≈ 0.0386（附录 H 参考值）。
 *
 * 公式：p = 2 × Σ_{i=0}^{min(b,c)} C(b+c, i) / 2^(b+c)，上限截断到 1。
 */
export function mcnemarExact(b: number, c: number): McNemarResult {
  if (!Number.isInteger(b) || b < 0) throw new Error(`b 必须是非负整数：${String(b)}`);
  if (!Number.isInteger(c) || c < 0) throw new Error(`c 必须是非负整数：${String(c)}`);
  const n = b + c;
  if (n === 0) return { b, c, p: 1, discordant: 0 };
  const k = Math.min(b, c);
  let logSum = Number.NEGATIVE_INFINITY;
  for (let i = 0; i <= k; i += 1) {
    const term = logChoose(n, i) - n * Math.log(2);
    logSum = logSum === Number.NEGATIVE_INFINITY ? term : Math.log(Math.exp(logSum) + Math.exp(term));
  }
  const p = Math.min(1, 2 * Math.exp(logSum));
  return { b, c, p, discordant: n };
}

export interface BootstrapOptions {
  /** 默认 42（附录 H：固定 seed 保证可复现）。 */
  readonly seed?: number;
  /** 默认 2000 次。 */
  readonly iterations?: number;
  /** 默认 0.05（95% 区间）。 */
  readonly alpha?: number;
}

export interface BootstrapResult extends Interval {
  readonly mean: number;
  readonly iterations: number;
  readonly seed: number;
  readonly n: number;
}

/** Mulberry32：小而确定的 PRNG（同一 seed 跨平台一致）。 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[index] as number;
}

/** 均值的 Bootstrap 百分位区间；固定 seed 时结果完全可复现。 */
export function bootstrapMean(samples: readonly number[], options: BootstrapOptions = {}): BootstrapResult {
  if (samples.length === 0) throw new Error('samples 不能为空');
  for (const value of samples) {
    if (!Number.isFinite(value)) throw new Error(`samples 含非有限值：${String(value)}`);
  }
  const seed = options.seed ?? 42;
  const iterations = options.iterations ?? 2000;
  const alpha = options.alpha ?? 0.05;
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new Error(`iterations 必须是正整数：${String(iterations)}`);
  }
  if (!(alpha > 0 && alpha < 1)) throw new Error(`alpha 必须在 (0,1)：${String(alpha)}`);

  const random = mulberry32(seed);
  const means: number[] = new Array<number>(iterations);
  const n = samples.length;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      sum += samples[Math.floor(random() * n)] as number;
    }
    means[iteration] = sum / n;
  }
  means.sort((a, b) => a - b);
  const mean = samples.reduce((sum, value) => sum + value, 0) / n;
  return {
    mean,
    low: percentile(means, alpha / 2),
    high: percentile(means, 1 - alpha / 2),
    iterations,
    seed,
    n,
  };
}
