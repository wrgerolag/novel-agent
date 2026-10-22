/**
 * S3-AI-01：AI 文风风险离线统计（FR-23 / QA-02 §9）。
 *
 * 输入只接受「分数 + 来源标签」，不在 eval 包中调模型。分数语义仍不是 authorship 概率。
 */
'use strict';

import { rankAuc } from '@novel/ai-engine';

import { mulberry32, wilson } from '../stats';

export interface ScoredStyleSample {
  readonly id: string;
  readonly label: 'human' | 'ai' | 'mixed' | 'humanized' | 'polished';
  readonly score: number;
  readonly workId: string;
  readonly model?: string;
  readonly genre?: string;
  readonly chars: number;
}

export interface StyleMetrics {
  readonly auc: number | null;
  readonly aucCi: readonly [number, number] | null;
  readonly tprAt1: number | null;
  readonly tprAt5: number | null;
  readonly humanHighRate: number | null;
  readonly humanVeryHighRate: number | null;
  readonly ece: number | null;
  readonly aiN: number;
  readonly humanN: number;
  readonly mixedN: number;
  readonly crossValidation: boolean;
}

export interface StyleSlice {
  readonly key: 'model' | 'genre' | 'length' | 'work';
  readonly value: string;
  readonly n: number;
  readonly aiMean: number | null;
  readonly humanMean: number | null;
  readonly highRate: number;
}

export interface StyleGate {
  readonly metric: string;
  readonly value: number | null;
  readonly threshold: number;
  readonly direction: 'min' | 'max';
  readonly conclusion: 'pass' | 'fail' | 'observe';
  readonly reason: string;
}

function positiveScores(samples: readonly ScoredStyleSample[]): number[] {
  return samples.filter((sample) => sample.label === 'ai').map((sample) => sample.score);
}

function negativeScores(samples: readonly ScoredStyleSample[]): number[] {
  return samples.filter((sample) => sample.label === 'human').map((sample) => sample.score);
}

/** Mann–Whitney AUC；AI 为正类。与 F1 启用判据共用 `@novel/ai-engine` 的同一实现。 */
export function styleAuc(samples: readonly ScoredStyleSample[]): number | null {
  const value = rankAuc(positiveScores(samples), negativeScores(samples));
  return value === null ? null : Math.round(value * 10_000) / 10_000;
}

function thresholdValues(samples: readonly ScoredStyleSample[]): number[] {
  const scores = [...new Set(samples.map((sample) => sample.score))].sort((a, b) => b - a);
  return scores.length === 0 ? [0] : [...scores, -1];
}

/** 在固定 FPR 下取最大 TPR；FPR 只按 human 样本计算。 */
export function styleTprAtFpr(
  samples: readonly ScoredStyleSample[],
  targetFpr: number,
): number | null {
  const positives = positiveScores(samples);
  const negatives = negativeScores(samples);
  if (positives.length === 0 || negatives.length === 0) return null;
  let best = 0;
  for (const threshold of thresholdValues(samples)) {
    const fpr = negatives.filter((score) => score >= threshold).length / negatives.length;
    if (fpr <= targetFpr) {
      const tpr = positives.filter((score) => score >= threshold).length / positives.length;
      best = Math.max(best, tpr);
    }
  }
  return Math.round(best * 10_000) / 10_000;
}

/** 期望校准误差：分数除以 100 作诊断概率，不解释为 authorship 概率。 */
export function expectedCalibrationError(samples: readonly ScoredStyleSample[]): number | null {
  const usable = samples.filter((sample) => sample.label === 'ai' || sample.label === 'human');
  if (usable.length === 0) return null;
  const bins = new Map<number, { n: number; sum: number; correct: number }>();
  for (const sample of usable) {
    const probability = sample.score / 100;
    const index = Math.min(9, Math.max(0, Math.floor(probability * 10)));
    const bin = bins.get(index) ?? { n: 0, sum: 0, correct: 0 };
    bin.n += 1;
    bin.sum += probability;
    bin.correct += sample.label === 'ai' ? 1 : 0;
    bins.set(index, bin);
  }
  let ece = 0;
  for (const bin of bins.values()) {
    const accuracy = bin.correct / bin.n;
    const confidence = bin.sum / bin.n;
    ece += (bin.n / usable.length) * Math.abs(accuracy - confidence);
  }
  return Math.round(ece * 10_000) / 10_000;
}

function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const data = [...values].sort((a, b) => a - b);
  const pos = (data.length - 1) * q;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  if (low === high) return data[low] ?? null;
  const a = data[low] ?? 0;
  const b = data[high] ?? 0;
  return a + (b - a) * (pos - low);
}

/** AUC 的 bootstrap 95% CI（按样本重采样，固定 seed）。 */
export function styleAucCi(
  samples: readonly ScoredStyleSample[],
  iterations = 2_000,
  seed = 42,
): readonly [number, number] | null {
  if (positiveScores(samples).length < 20 || negativeScores(samples).length < 20) return null;
  const random = mulberry32(seed);
  const values: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const bootstrap = Array.from(
      { length: samples.length },
      () => samples[Math.floor(random() * samples.length)] as ScoredStyleSample,
    );
    const value = styleAuc(bootstrap);
    if (value !== null) values.push(value);
  }
  const lower = quantile(values, 0.025);
  const upper = quantile(values, 0.975);
  return lower === null || upper === null
    ? null
    : [Math.round(lower * 10_000) / 10_000, Math.round(upper * 10_000) / 10_000];
}

export function computeStyleMetricsSummary(samples: readonly ScoredStyleSample[]): StyleMetrics {
  const humans = samples.filter((sample) => sample.label === 'human');
  const aIs = samples.filter((sample) => sample.label === 'ai');
  const mixed = samples.filter((sample) => sample.label !== 'human' && sample.label !== 'ai');
  const humanHigh = humans.filter((sample) => sample.score >= 55).length;
  const humanVeryHigh = humans.filter((sample) => sample.score >= 80).length;
  return {
    auc: styleAuc(samples),
    aucCi: styleAucCi(samples),
    tprAt1: styleTprAtFpr(samples, 0.01),
    tprAt5: styleTprAtFpr(samples, 0.05),
    humanHighRate: humans.length === 0 ? null : Math.round((humanHigh / humans.length) * 10_000) / 10_000,
    humanVeryHighRate:
      humans.length === 0 ? null : Math.round((humanVeryHigh / humans.length) * 10_000) / 10_000,
    ece: expectedCalibrationError(samples),
    aiN: aIs.length,
    humanN: humans.length,
    mixedN: mixed.length,
    crossValidation: new Set(samples.map((sample) => sample.workId)).size >= 2,
  };
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100;
}

function groupSlice(
  samples: readonly ScoredStyleSample[],
  key: StyleSlice['key'],
  pick: (sample: ScoredStyleSample) => string,
): StyleSlice[] {
  const groups = new Map<string, ScoredStyleSample[]>();
  for (const sample of samples) {
    const value = pick(sample);
    groups.set(value, [...(groups.get(value) ?? []), sample]);
  }
  return [...groups]
    .map(([value, list]) => ({
      key,
      value,
      n: list.length,
      aiMean: mean(list.filter((sample) => sample.label === 'ai').map((sample) => sample.score)),
      humanMean: mean(list.filter((sample) => sample.label === 'human').map((sample) => sample.score)),
      highRate: Math.round((list.filter((sample) => sample.score >= 55).length / list.length) * 10_000) / 10_000,
    }))
    .sort((a, b) => a.value.localeCompare(b.value));
}

export function computeStyleSlices(samples: readonly ScoredStyleSample[]): StyleSlice[] {
  return [
    ...groupSlice(samples, 'work', (sample) => sample.workId),
    ...groupSlice(
      samples.filter((sample) => sample.model !== undefined),
      'model',
      (sample) => sample.model ?? 'unknown',
    ),
    ...groupSlice(
      samples.filter((sample) => sample.genre !== undefined),
      'genre',
      (sample) => sample.genre ?? 'unknown',
    ),
    ...groupSlice(samples, 'length', (sample) =>
      sample.chars < 800 ? '350-800' : sample.chars < 2_000 ? '800-2000' : '2000+',
    ),
  ];
}

export function judgeStyleGate(
  metric: string,
  value: number | null,
  threshold: number,
  direction: 'min' | 'max',
  samples: readonly ScoredStyleSample[],
): StyleGate {
  const humanN = samples.filter((sample) => sample.label === 'human').length;
  const aiN = samples.filter((sample) => sample.label === 'ai').length;
  if (value === null) {
    return { metric, value, threshold, direction, conclusion: 'observe', reason: '样本或类别不足，无法计算' };
  }
  if (humanN < 300 || aiN < 300) {
    return {
      metric,
      value,
      threshold,
      direction,
      conclusion: 'observe',
      reason: `人类 ${String(humanN)} / AI ${String(aiN)}，未达 300 段`,
    };
  }
  const ok = direction === 'min' ? value >= threshold : value <= threshold;
  return {
    metric,
    value,
    threshold,
    direction,
    conclusion: ok ? 'pass' : 'fail',
    reason: direction === 'min' ? `实测 ${String(value)} ≥ ${String(threshold)}` : `实测 ${String(value)} ≤ ${String(threshold)}`,
  };
}

export function judgeStyleGates(
  samples: readonly ScoredStyleSample[],
  metrics: StyleMetrics,
): StyleGate[] {
  return [
    judgeStyleGate('AUC', metrics.auc, 0.75, 'min', samples),
    judgeStyleGate('TPR@FPR=5%', metrics.tprAt5, 0.5, 'min', samples),
    judgeStyleGate('人类 high 比例', metrics.humanHighRate, 0.05, 'max', samples),
    judgeStyleGate('ECE', metrics.ece, 0.1, 'max', samples),
  ];
}

export interface StyleRegression {
  readonly metric: string;
  readonly previous: number | null;
  readonly current: number | null;
  readonly drift: number | null;
  readonly limit: number;
  readonly direction: 'up' | 'down';
  readonly conclusion: 'pass' | 'fail' | 'observe';
  readonly reason: string;
}

export interface StyleRegressionInput {
  readonly previous: Pick<StyleMetrics, 'humanHighRate' | 'tprAt5' | 'ece'>;
  readonly current: Pick<StyleMetrics, 'humanHighRate' | 'tprAt5' | 'ece'>;
  readonly previousCorpusHash?: string;
  readonly currentCorpusHash?: string;
}

/**
 * P1 回归门禁（ADR-23 决策 6）：只比「相对上一次」的退化幅度，不设绝对分数门禁。
 *
 * 语料哈希不同 → 两份报告不可比，一律 observe（不得为了让门禁好看而跨语料对比）。
 */
export function judgeStyleRegressions(input: StyleRegressionInput): StyleRegression[] {
  const comparable =
    input.previousCorpusHash === undefined ||
    input.currentCorpusHash === undefined ||
    input.previousCorpusHash === input.currentCorpusHash;

  const rows: ReadonlyArray<{
    metric: string;
    key: keyof StyleRegressionInput['previous'];
    limit: number;
    direction: 'up' | 'down';
  }> = [
    { metric: '人类 high 比例', key: 'humanHighRate', limit: 0.02, direction: 'up' },
    { metric: 'TPR@FPR=5%', key: 'tprAt5', limit: 0.05, direction: 'down' },
    { metric: 'ECE', key: 'ece', limit: 0.05, direction: 'up' },
  ];

  return rows.map((row) => {
    const previous = input.previous[row.key];
    const current = input.current[row.key];
    if (previous === null || current === null) {
      return {
        metric: row.metric,
        previous,
        current,
        drift: null,
        limit: row.limit,
        direction: row.direction,
        conclusion: 'observe',
        reason: '上一轮或本轮指标缺失，无法比较',
      };
    }
    if (!comparable) {
      return {
        metric: row.metric,
        previous,
        current,
        drift: Math.round((current - previous) * 10_000) / 10_000,
        limit: row.limit,
        direction: row.direction,
        conclusion: 'observe',
        reason: '语料哈希不同，两份报告不可比',
      };
    }
    const drift = Math.round((current - previous) * 10_000) / 10_000;
    const worse = row.direction === 'up' ? drift > row.limit : drift < -row.limit;
    return {
      metric: row.metric,
      previous,
      current,
      drift,
      limit: row.limit,
      direction: row.direction,
      conclusion: worse ? 'fail' : 'pass',
      reason:
        row.direction === 'up'
          ? `上升 ${String(drift)}，允许上限 ${String(row.limit)}`
          : `变化 ${String(drift)}，允许下限 -${String(row.limit)}`,
    };
  });
}

export function humanConfidenceInterval(rate: number | null, n: number | null): readonly [number, number] | null {
  if (rate === null || n === null || n === 0) return null;
  const successes = Math.round(rate * n);
  const interval = wilson(successes, n);
  return [Math.round(interval.low * 10_000) / 10_000, Math.round(interval.high * 10_000) / 10_000];
}

export function renderStyleReport(input: {
  readonly corpusHash: string;
  readonly generatedAt: string;
  readonly metrics: StyleMetrics;
  readonly gates: StyleGate[];
  readonly slices: readonly StyleSlice[];
  readonly sampleCount: number;
  readonly scoringMethod?: string;
  readonly calibrationNote?: string;
  readonly regressions?: readonly StyleRegression[];
}): string {
  const humanHighCi = humanConfidenceInterval(input.metrics.humanHighRate, input.metrics.humanN);
  const lines = [
    '# AI 文风风险离线评测报告',
    '',
    `生成时间：${input.generatedAt}`,
    `语料哈希：${input.corpusHash}`,
    `打分方法：${input.scoringMethod ?? '未标注'}`,
    ...(input.calibrationNote === undefined ? [] : [`校准判据：${input.calibrationNote}`]),
    `样本：${String(input.sampleCount)}（human=${String(input.metrics.humanN)}, ai=${String(input.metrics.aiN)}, mixed/other=${String(input.metrics.mixedN)}）`,
    '',
    '| 指标 | 结果 | 结论 | 说明 |',
    '|---|---:|---|---|',
    ...input.gates.map((gate) => [
      `| ${gate.metric}`,
      `| ${gate.value === null ? '-' : String(gate.value)}`,
      `| ${gate.conclusion}`,
      `| ${gate.reason} |`,
    ].join(' ')),
    '',
    `AUC 95% CI：${input.metrics.aucCi === null ? '样本不足，不报告' : `[${String(input.metrics.aucCi[0])}, ${String(input.metrics.aucCi[1])}]`}`,
    `人类 high Wilson 95% CI：${humanHighCi === null ? '样本不足' : `[${String(humanHighCi[0])}, ${String(humanHighCi[1])}]`}`,
    `TPR@FPR=1%：${String(input.metrics.tprAt1 ?? '-')}`,
    `人类 very_high：${String(input.metrics.humanVeryHighRate ?? '-')}`,
    '',
    ...(input.regressions === undefined || input.regressions.length === 0
      ? []
      : [
          '## P1 回归门禁（相对上一轮，不设绝对分数门槛）',
          '',
          '| 指标 | 上一轮 | 本轮 | 变化 | 允许幅度 | 结论 | 说明 |',
          '|---|---:|---:|---:|---:|---|---|',
          ...input.regressions.map(
            (row) =>
              `| ${row.metric} | ${String(row.previous ?? '-')} | ${String(row.current ?? '-')} | ${String(row.drift ?? '-')} | ${row.direction === 'up' ? `+${String(row.limit)}` : `-${String(row.limit)}`} | ${row.conclusion} | ${row.reason} |`,
          ),
          '',
        ]),
    '## 分片',
    '',
    '| 维度 | 分片 | 样本 | AI 均值 | 人类均值 | high 比例 |',
    '|---|---|---:|---:|---:|---:|',
    ...input.slices.map(
      (slice) =>
        `| ${slice.key} | ${slice.value} | ${String(slice.n)} | ${String(slice.aiMean ?? '-')} | ${String(slice.humanMean ?? '-')} | ${String(slice.highRate)} |`,
    ),
    '',
    '> 本报告是诊断/回归指标，不作为 AI 署名判定或质量验收门槛。',
  ];
  return `${lines.join('\n')}\n`;
}
