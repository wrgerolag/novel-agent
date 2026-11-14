/**
 * AI 文风风险 F1 校准（S3-AI-02；架构 ADR-23 决策 3）。
 *
 * 浅层逻辑回归 + 非负权重 + 按作品留一交叉验证。相对 F0 AUC 提升 <0.03 则**保留 F0**，
 * 不写模型（ADR-23 推翻条件 ②）。F1 输出是「风险指数」，分档仍锚定作者人类基线，
 * 因此报告里不存在也不允许存在「AI 生成概率」。
 */
'use strict';

import {
  AI_STYLE_BAND_VERSION,
  AI_STYLE_CALIBRATION_VERSION,
  AI_STYLE_F1_METHOD,
  AI_STYLE_F1_MIN_GAIN,
} from './types';
import type {
  AiStyleBaseline,
  AiStyleCalibration,
  AiStyleCvFold,
  AiStyleF1Model,
  AiStyleSample,
  AiStyleWorkBaseline,
} from './types';
import {
  AI_STYLE_F1_FEATURE_IDS,
  buildAiStyleBaseline,
  f1FeatureVector,
  f1Index,
  rawRiskFromFeatures,
  scoreFromIndex,
  thresholdsFromIndices,
} from './band';
import type { AiStyleComputeOptions } from './band';
import { computeAiStyleRawFeatures } from './features';

export interface AiStyleCalibrateOptions {
  readonly corpusHash: string;
  readonly createdAt?: string;
  readonly compute?: AiStyleComputeOptions;
  /** 启用 F1 所需的最小 AUC 增量（文档口径 0.03）。 */
  readonly minGain?: number;
  /** 训练 F1 所需的最少人类/AI 标注段数。 */
  readonly minPerClass?: number;
  readonly iterations?: number;
  readonly learningRate?: number;
  readonly l2?: number;
}

export interface TrainingRow {
  readonly workId: string;
  readonly label: number;
  readonly vector: Readonly<Record<string, number>>;
  readonly f0: number;
}

function sigmoid(value: number): number {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

/** Mann–Whitney AUC；正类分数高于负类记 1 分，相等记 0.5。与 eval 包共用同一实现。 */
export function rankAuc(positives: readonly number[], negatives: readonly number[]): number | null {
  if (positives.length === 0 || negatives.length === 0) return null;
  let wins = 0;
  let ties = 0;
  for (const positive of positives) {
    for (const negative of negatives) {
      if (positive > negative) wins += 1;
      else if (positive === negative) ties += 1;
    }
  }
  return (wins + ties / 2) / (positives.length * negatives.length);
}

/**
 * 非负权重逻辑回归：投影梯度下降，每步把权重裁剪回 ≥0。
 *
 * 特征取值域已是 0–1 分位风险，无需标准化；非负约束保证「该维度越偏离人类基线 →
 * 风险指数越高」这条解释在任何输入下都成立。
 */
export function fitNonNegativeLogistic(
  rows: readonly TrainingRow[],
  options: {
    readonly iterations?: number | undefined;
    readonly learningRate?: number | undefined;
    readonly l2?: number | undefined;
  } = {},
): { readonly weights: readonly number[]; readonly intercept: number } {
  const iterations = options.iterations ?? 600;
  const learningRate = options.learningRate ?? 0.5;
  const l2 = options.l2 ?? 0.01;
  const dim = AI_STYLE_F1_FEATURE_IDS.length;
  const weights = new Array<number>(dim).fill(0);
  let intercept = 0;
  if (rows.length === 0) return { weights, intercept };

  for (let step = 0; step < iterations; step += 1) {
    const gradients = new Array<number>(dim).fill(0);
    let interceptGradient = 0;
    for (const row of rows) {
      const value = f1Index({ weights, intercept }, row.vector);
      const error = sigmoid(value) - row.label;
      interceptGradient += error;
      for (const [position, id] of AI_STYLE_F1_FEATURE_IDS.entries()) {
        gradients[position] = (gradients[position] ?? 0) + error * (row.vector[id] ?? 0.5);
      }
    }
    const scale = learningRate / rows.length;
    for (const position of weights.keys()) {
      const gradient = (gradients[position] ?? 0) / rows.length + 2 * l2 * (weights[position] ?? 0);
      weights[position] = Math.max(0, (weights[position] ?? 0) - scale * gradient);
    }
    intercept -= scale * (interceptGradient / rows.length);
  }
  return { weights, intercept };
}

function usable(samples: readonly AiStyleSample[]): AiStyleSample[] {
  return samples.filter((sample) => (sample.label === 'human' || sample.label === 'ai') && sample.text.trim() !== '');
}

/** 建作品基线所需的最少章数（D2：≥20 章）。少于这个数分位不可靠，宁可建不出来。 */
export const WORK_BASELINE_MIN_SAMPLES = 20;

/**
 * 每作品文风基线（D2）：用作者**自己写过的章**算分位。
 *
 * 与 `buildAiStyleCalibration` 的分工：那个回答「人类/模型之间的分界在哪」（跨作者），
 * 这个回答「你自己的笔法是什么样」（同作者）。`profile.voiceDrift` 用后者才有意义——
 * 否则作者爱用短句这件事，会被全局基线当成异常反复报警。
 *
 * 污染防护由调用方负责：`origin='ai'` 的章不得传进来（基线向模型收敛是最隐蔽的失败模式）。
 */
export function buildWorkBaseline(input: {
  readonly workId: string;
  readonly samples: readonly AiStyleSample[];
  readonly corpusHash?: string;
  readonly builtAt?: string;
  readonly compute?: AiStyleComputeOptions;
  readonly minSamples?: number;
  readonly sources?: Readonly<Record<string, number>>;
}): AiStyleWorkBaseline {
  const minSamples = input.minSamples ?? WORK_BASELINE_MIN_SAMPLES;
  const humans = input.samples.filter(
    (sample) => sample.label === 'human' && sample.text.trim() !== '',
  );
  if (humans.length < minSamples) {
    throw new Error(
      `作品基线至少需要 ${String(minSamples)} 章作者原稿，当前只有 ${String(humans.length)} 章`,
    );
  }
  const baseline = buildAiStyleBaseline(humans, {
    corpusHash: input.corpusHash ?? `work:${input.workId}`,
    compute: input.compute ?? {},
  });
  return {
    version: baseline.version,
    method: baseline.method,
    workId: input.workId,
    corpusHash: baseline.corpusHash,
    sampleCount: humans.length,
    builtAt: input.builtAt ?? new Date().toISOString(),
    featureQuantiles: baseline.featureQuantiles,
    ...(input.sources === undefined ? {} : { sources: input.sources }),
  };
}

function riskVector(
  sample: AiStyleSample,
  baseline: AiStyleBaseline,
  compute: AiStyleComputeOptions,
): TrainingRow {
  const raw = computeAiStyleRawFeatures(sample.text, compute);
  const risk = rawRiskFromFeatures(raw.values, baseline.featureQuantiles);
  return {
    workId: sample.workId,
    label: sample.label === 'ai' ? 1 : 0,
    vector: f1FeatureVector(risk.features, risk.profile.voiceDrift),
    f0: scoreFromIndex(risk.raw, baseline.scoreThresholds),
  };
}

/** 用「排除自身作品」的人类基线算特征，保证交叉验证不把样本自身算进基线。 */
function rowsForWorks(
  samples: readonly AiStyleSample[],
  compute: AiStyleComputeOptions,
): readonly TrainingRow[] {
  const humans = samples.filter((sample) => sample.label === 'human');
  const works = [...new Set(samples.map((sample) => sample.workId))];
  const rows: TrainingRow[] = [];
  for (const work of works) {
    const trainingHumans = humans.filter((sample) => sample.workId !== work);
    if (trainingHumans.length === 0) continue;
    const baseline = buildAiStyleBaseline(trainingHumans, { corpusHash: `loo:${work}`, compute });
    for (const sample of samples.filter((item) => item.workId === work)) {
      rows.push(riskVector(sample, baseline, compute));
    }
  }
  return rows;
}

/** 线上推理用的特征：与 `computeAiStyleReport` 完全同口径（全量人类基线）。 */
function rowsForBaseline(
  samples: readonly AiStyleSample[],
  baseline: AiStyleBaseline,
  compute: AiStyleComputeOptions,
): readonly TrainingRow[] {
  return samples.map((sample) => riskVector(sample, baseline, compute));
}

function aucOf<T extends { readonly label: number }>(
  rows: readonly T[],
  score: (row: T) => number,
): number | null {
  return rankAuc(
    rows.filter((row) => row.label === 1).map(score),
    rows.filter((row) => row.label === 0).map(score),
  );
}

function round(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10_000) / 10_000;
}

/**
 * 构建版本化校准包：F0 基线恒在，F1 仅在按作品交叉验证证明有增量后写入。
 *
 * 交叉验证用「排除自身作品」的基线；最终模型与线上推理改用全量基线，
 * 保证 calibration.json 里的权重与 `computeAiStyleReport` 的实际输入同口径。
 */
export function buildAiStyleCalibration(
  samples: readonly AiStyleSample[],
  options: AiStyleCalibrateOptions,
): AiStyleCalibration {
  const compute = options.compute ?? {};
  const minGain = options.minGain ?? AI_STYLE_F1_MIN_GAIN;
  const minPerClass = options.minPerClass ?? 30;
  const labeled = usable(samples);
  const humans = labeled.filter((sample) => sample.label === 'human');
  const works = [...new Set(labeled.map((sample) => sample.workId))];
  const band = buildAiStyleBaseline(humans, { corpusHash: options.corpusHash, compute });

  const base: Omit<AiStyleCalibration, 'model' | 'activeMethod' | 'cv'> = {
    version: AI_STYLE_CALIBRATION_VERSION,
    corpusHash: options.corpusHash,
    sampleCount: labeled.length,
    createdAt: options.createdAt ?? new Date().toISOString(),
    band,
  };

  const aiN = labeled.length - humans.length;
  const disabled = (note: string, perWork: readonly AiStyleCvFold[] = []): AiStyleCalibration => ({
    ...base,
    model: null,
    activeMethod: AI_STYLE_BAND_VERSION,
    cv: {
      works: works.length,
      humanN: humans.length,
      aiN,
      aucF0: null,
      aucF1: null,
      deltaAuc: null,
      minGain,
      enabled: false,
      note,
      perWork,
    },
  });

  if (works.length < 2) return disabled('单一作品无法按作品交叉验证，保留 F0');
  if (humans.length < minPerClass || aiN < minPerClass) {
    return disabled(`标注不足（human=${String(humans.length)}, ai=${String(aiN)}，需要各 ≥${String(minPerClass)}）`);
  }

  const rows = rowsForWorks(labeled, compute);
  const pooledF0 = aucOf(rows, (row) => row.f0);
  const perWork: AiStyleCvFold[] = [];
  const predictions: Array<TrainingRow & { readonly f1: number }> = [];

  for (const work of works) {
    const training = rows.filter((row) => row.workId !== work);
    const test = rows.filter((row) => row.workId === work);
    if (training.length === 0 || test.length === 0) continue;
    const fitted = fitNonNegativeLogistic(training, {
      iterations: options.iterations,
      learningRate: options.learningRate,
      l2: options.l2,
    });
    const model: AiStyleF1Model = {
      method: AI_STYLE_F1_METHOD,
      featureIds: AI_STYLE_F1_FEATURE_IDS,
      weights: fitted.weights,
      intercept: fitted.intercept,
      thresholds: { p95: 0, p98: 0, p995: 0, max: 0 },
    };
    const scored = test.map((row) => ({ ...row, f1: f1Index(model, row.vector) }));
    predictions.push(...scored);
    perWork.push({
      workId: work,
      n: test.length,
      aucF0: round(aucOf(test, (row) => row.f0)),
      aucF1: round(aucOf(scored, (row) => row.f1)),
    });
  }

  const aucF1Pooled = rankAuc(
    predictions.filter((row) => row.label === 1).map((row) => row.f1),
    predictions.filter((row) => row.label === 0).map((row) => row.f1),
  );
  const delta = aucF1Pooled === null || pooledF0 === null ? null : aucF1Pooled - pooledF0;
  const cv = {
    works: works.length,
    humanN: humans.length,
    aiN,
    aucF0: round(pooledF0),
    aucF1: round(aucF1Pooled),
    deltaAuc: round(delta),
    minGain,
    enabled: delta !== null && delta >= minGain,
    note:
      delta === null
        ? '交叉验证样本不足以计算 AUC，保留 F0'
        : delta >= minGain
          ? `F1 相对 F0 AUC +${(Math.round(delta * 1000) / 1000).toFixed(3)} ≥ ${String(minGain)}，启用 F1`
          : `F1 相对 F0 AUC ${(Math.round(delta * 1000) / 1000).toFixed(3)} < ${String(minGain)}，保留 F0`,
    perWork,
  };

  if (!cv.enabled || delta === null) return { ...base, model: null, activeMethod: AI_STYLE_BAND_VERSION, cv };

  const productionRows = rowsForBaseline(labeled, band, compute);
  const fitted = fitNonNegativeLogistic(productionRows, {
    iterations: options.iterations,
    learningRate: options.learningRate,
    l2: options.l2,
  });
  const draft: AiStyleF1Model = {
    method: AI_STYLE_F1_METHOD,
    featureIds: AI_STYLE_F1_FEATURE_IDS,
    weights: fitted.weights.map((value) => Math.round(value * 1e6) / 1e6),
    intercept: Math.round(fitted.intercept * 1e6) / 1e6,
    thresholds: { p95: 0, p98: 0, p995: 0, max: 0 },
  };
  const humanIndices = productionRows
    .filter((row) => row.label === 0)
    .map((row) => f1Index(draft, row.vector));
  const thresholds = thresholdsFromIndices(humanIndices);
  // 人类风险指数无分布展布时，45/55/80 锚定退化成分步函数，分档失去意义 → 保留 F0。
  if (!(thresholds.max > thresholds.p95)) {
    return {
      ...base,
      model: null,
      activeMethod: AI_STYLE_BAND_VERSION,
      cv: { ...cv, enabled: false, note: '人类风险指数无展布（P95 = 最大值），分档退化，保留 F0' },
    };
  }
  return {
    ...base,
    activeMethod: AI_STYLE_F1_METHOD,
    model: { ...draft, thresholds },
    cv,
  };
}
