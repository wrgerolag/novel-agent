/**
 * QA-02 统计规则（附录 H）：Wilson 区间、Cohen's κ（bootstrap CI）、一致性密度、斜率与结论判定。
 *
 * 核心规则（H.2）：
 * - 比例类用 Wilson 95% CI；**点估计达标但 CI 下限未达最低可接受线 → 只能写 observe**；
 * - 最低可接受线由 `ciFloor` 给出（缺省 = 目标值）；比例类按任务分解 §5 取「目标 −15pp」；
 * - κ 的 CI 宽度 >0.20 → observe（`maxCiWidth`）；样本不足（n < 要求）→ observe；
 * - 工程型（exact=true）可直接 pass/fail，不需要 CI；
 * - 口径版本 / seed 必须随报告记录（`METRIC_VERSION`）。
 */
'use strict';

import { wilson } from './stats';

export const METRIC_VERSION = 'H-v1' as const;
export const DEFAULT_SEED = 20261022;

export type QaConclusion = 'pass' | 'fail' | 'observe';

export interface ProportionInput {
  readonly successes: number;
  readonly n: number;
}

export interface Ci {
  readonly lower: number;
  readonly upper: number;
}

/** Cohen's κ（两评分者、同一组样本、类别为字符串）。 */
export function cohenKappa(pairs: readonly { readonly a: string; readonly b: string }[]): number | null {
  if (pairs.length === 0) return null;
  const categories = [...new Set(pairs.flatMap((pair) => [pair.a, pair.b]))];
  const n = pairs.length;
  const observed = pairs.filter((pair) => pair.a === pair.b).length / n;
  let expected = 0;
  for (const category of categories) {
    const aCount = pairs.filter((pair) => pair.a === category).length / n;
    const bCount = pairs.filter((pair) => pair.b === category).length / n;
    expected += aCount * bCount;
  }
  if (expected >= 1) return 1;
  return Math.round(((observed - expected) / (1 - expected)) * 10_000) / 10_000;
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** κ 的 bootstrap 95% CI（固定 seed，可复现）。 */
export function kappaBootstrapCi(
  pairs: readonly { readonly a: string; readonly b: string }[],
  options: { readonly seed?: number; readonly iterations?: number } = {},
): Ci | null {
  if (pairs.length < 10) return null;
  const random = prng(options.seed ?? DEFAULT_SEED);
  const iterations = options.iterations ?? 2_000;
  const values: number[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const sample = Array.from({ length: pairs.length }, () => pairs[Math.floor(random() * pairs.length)] as { a: string; b: string });
    const value = cohenKappa(sample);
    if (value !== null && Number.isFinite(value)) values.push(value);
  }
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const at = (q: number): number => values[Math.min(values.length - 1, Math.max(0, Math.ceil(q * values.length) - 1))] as number;
  return { lower: Math.round(at(0.025) * 10_000) / 10_000, upper: Math.round(at(0.975) * 10_000) / 10_000 };
}

/** 一致性密度：实质矛盾数 / 字数 × 10000（处/万字）。 */
export function consistencyDensity(issues: number, words: number): number | null {
  if (words <= 0) return null;
  return Math.round(((issues / words) * 10_000) * 10_000) / 10_000;
}

/** 斜率 = 第 50 章密度 ÷ 第 10 章密度（第 10 章为 0 时不可判定）。 */
export function consistencySlope(densityCh10: number | null, densityCh50: number | null): number | null {
  if (densityCh10 === null || densityCh50 === null || densityCh10 <= 0) return null;
  return Math.round((densityCh50 / densityCh10) * 100) / 100;
}

export interface MetricResult {
  readonly id: string;
  readonly label: string;
  /** 点估计（比例/密度/斜率/κ/毫秒/微元…）。 */
  readonly value: number | null;
  /** 阈值：min=越大越好；max=越小越好。 */
  readonly threshold: number;
  readonly direction: 'min' | 'max';
  /** 比例类可给 successes/n，脚本自动算 Wilson 95% CI。 */
  readonly successes?: number;
  readonly n?: number;
  /** 已有 CI（连续指标 bootstrap）。 */
  readonly ci?: Ci;
  /** 最小样本量（不足 → observe）。 */
  readonly minN?: number;
  /**
   * 最低可接受线（H.2 的「CI 下限 ≥ 最低可接受线」）。
   * 未设置时：无 maxCiWidth → 取 threshold；仅设 maxCiWidth（κ 口径）→ 不做下限判定。
   */
  readonly ciFloor?: number;
  /** CI 宽度上限；超过视为样本不足 → observe（κ 用，H.2 定 0.20）。 */
  readonly maxCiWidth?: number;
  /** 是否要求 CI 才能判 pass；默认 true，斜率等 G4 口径可显式关闭。 */
  readonly requireCi?: boolean;
  /** 工程型：可直接 pass/fail（不需要 CI）。 */
  readonly exact?: boolean;
  readonly note?: string;
}

export interface MetricJudgement {
  readonly metric: MetricResult;
  readonly ci: Ci | null;
  readonly conclusion: QaConclusion;
  readonly reason: string;
}

/** 结论判定（H.2）：点估计 + CI 双条件；样本不足或 CI 缺失 → observe。 */
export function judgeMetric(metric: MetricResult): MetricJudgement {
  const ci =
    metric.ci ??
    (metric.successes === undefined || metric.n === undefined || metric.n <= 0
      ? null
      : (() => {
          const estimate = wilson(metric.successes, metric.n);
          return { lower: estimate.low, upper: estimate.high };
        })());

  if (metric.value === null) {
    return { metric, ci, conclusion: 'observe', reason: '指标不可计算（样本或输入不足）' };
  }
  if (metric.minN !== undefined && (metric.n === undefined || metric.n < metric.minN)) {
    return {
      metric,
      ci,
      conclusion: 'observe',
      reason: `样本量 ${String(metric.n ?? 0)} < 要求 ${String(metric.minN)}，只能观察`,
    };
  }

  const meetsPoint =
    metric.direction === 'min' ? metric.value >= metric.threshold : metric.value <= metric.threshold;

  if (metric.exact === true) {
    return {
      metric,
      ci,
      conclusion: meetsPoint ? 'pass' : 'fail',
      reason: meetsPoint ? '工程型指标达标' : `工程型指标未达标（${metric.value} vs ${metric.threshold}）`,
    };
  }

  if (!meetsPoint) {
    return {
      metric,
      ci,
      conclusion: 'fail',
      reason: `点估计未达标（${metric.value.toFixed(2)} vs ${String(metric.threshold)}）`,
    };
  }
  if (metric.maxCiWidth !== undefined) {
    if (ci === null) {
      return { metric, ci, conclusion: 'observe', reason: '点估计达标但缺少 95% CI，无法判断稳定性' };
    }
    const width = Math.round((ci.upper - ci.lower) * 10_000) / 10_000;
    if (width > metric.maxCiWidth) {
      return {
        metric,
        ci,
        conclusion: 'observe',
        reason: `点估计达标但 95% CI 宽度 ${width.toFixed(2)} > ${String(metric.maxCiWidth)}，按 H.2 视为样本不足`,
      };
    }
  }
  if (metric.requireCi === false) {
    return {
      metric,
      ci,
      conclusion: 'pass',
      reason: `点估计达标（${metric.value.toFixed(2)} vs ${String(metric.threshold)}；该指标只看点估计）`,
    };
  }
  if (ci === null) {
    return { metric, ci, conclusion: 'observe', reason: '点估计达标但缺少 95% CI，只能观察' };
  }
  const floor = metric.ciFloor ?? (metric.maxCiWidth === undefined ? metric.threshold : undefined);
  if (floor !== undefined) {
    const ciMeets = metric.direction === 'min' ? ci.lower >= floor : ci.upper <= floor;
    if (!ciMeets) {
      return {
        metric,
        ci,
        conclusion: 'observe',
        reason: `点估计达标但 95% CI [${ci.lower.toFixed(2)}, ${ci.upper.toFixed(2)}] 未越过最低可接受线 ${String(floor)}，按 H.2 只能写 observe`,
      };
    }
    return {
      metric,
      ci,
      conclusion: 'pass',
      reason: `点估计与 95% CI [${ci.lower.toFixed(2)}, ${ci.upper.toFixed(2)}] 均达标（最低可接受线 ${String(floor)}）`,
    };
  }
  return {
    metric,
    ci,
    conclusion: 'pass',
    reason: '点估计与 95% CI 宽度均达标（该指标只判定点估计与稳定性）',
  };
}

export interface Qa02Input {
  readonly title?: string;
  readonly metricVersion?: string;
  readonly seed?: number;
  readonly generatedAt?: string;
  readonly items: readonly MetricResult[];
}

/** 汇总报告（Markdown）：每条含 conclusion 与理由；模板由空 items 生成。 */
export function renderQa02Report(input: Qa02Input): string {
  const judged = input.items.map(judgeMetric);
  const lines = [
    `# ${input.title ?? '测量汇总报告'}（${input.generatedAt ?? new Date().toISOString().slice(0, 10)}）`,
    '',
    `- 口径版本：${input.metricVersion ?? METRIC_VERSION}`,
    `- 随机 seed：${String(input.seed ?? DEFAULT_SEED)}（抽样与 bootstrap 必须复现此 seed）`,
    `- 判定规则：达标 = 点估计达标 **且** 95% CI 越过最低可接受线；比例类最低线默认取「目标 −15pp」；样本不足/CI 缺失 → observe（H.2）`,
    '',
    '| 指标 | 点估计 | 95% CI | 目标 / 判定条件 | 结论 | 理由 |',
    '|---|---|---|---|---|---|',
    ...judged.map((item) => {
      const ci = item.ci === null ? '-' : `[${item.ci.lower.toFixed(2)}, ${item.ci.upper.toFixed(2)}]`;
      const value = item.metric.value === null ? '—' : String(item.metric.value);
      const conditions = [`${item.metric.direction === 'min' ? '≥' : '≤'} ${String(item.metric.threshold)}`];
      if (item.metric.ciFloor !== undefined && item.metric.ciFloor !== item.metric.threshold) {
        conditions.push(`CI ${item.metric.direction === 'min' ? '下限' : '上限'} ${String(item.metric.ciFloor)}`);
      }
      if (item.metric.maxCiWidth !== undefined) conditions.push(`CI 宽度 ≤${String(item.metric.maxCiWidth)}`);
      if (item.metric.requireCi === false) conditions.push('只看点估计');
      return `| ${item.metric.label} | ${value}${item.metric.n === undefined ? '' : `（n=${String(item.metric.n)}）`} | ${ci} | ${conditions.join('；')} | **${item.conclusion}** | ${item.reason} |`;
    }),
    '',
    '## 汇总',
    '',
    ...(['pass', 'fail', 'observe'] as const).map((conclusion) => {
      const count = judged.filter((item) => item.conclusion === conclusion).length;
      return `- ${conclusion}: ${String(count)}`;
    }),
    '',
    '## 已知局限（H.6，必须随报告声明）',
    '',
    '1. 公开测速口径差异大，时延必须本机实测；',
    '2. NER/一致性基准多为英文，中文小说需重测基线；',
    '3. AI 文本检测器不可靠，不用于验收；',
    '4. 单人评审只能用重测 κ 近似多评者一致性；κ CI 宽度 >0.20 视为样本不足。',
    '',
  ];
  return lines.join('\n');
}
