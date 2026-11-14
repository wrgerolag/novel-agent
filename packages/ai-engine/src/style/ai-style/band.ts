/**
 * AI 文风风险人类基线与分档（S3-AI-01；ADR-23）。
 *
 * 45/55/80 分别锚定作者人类基线的 raw 分 P95/P98/P99.5；**不是 AI 概率**。
 */
'use strict';

import {
  AI_STYLE_BAND_VERSION,
  AI_STYLE_CALIBRATION_VERSION,
  AI_STYLE_F1_METHOD,
  AI_STYLE_VERSION,
} from './types';
import type {
  AiStyleBand,
  AiStyleBaseline,
  AiStyleCalibration,
  AiStyleConfidence,
  AiStyleEvidence,
  AiStyleF1Model,
  AiStyleFeatureValue,
  AiStyleProfile,
  AiStyleReport,
  AiStyleSample,
  AiStyleScoreThresholds,
  AiStyleWorkBaseline,
} from './types';
import { AI_STYLE_FEATURE_SPECS, computeAiStyleRawFeatures } from './features';

const DIMENSION_WEIGHTS: Readonly<Record<string, number>> = {
  rhythm: 0.25,
  lexicon: 0.2,
  structure: 0.2,
  narrative: 0.15,
  fingerprint: 0.05,
  voiceDrift: 0.15,
};

export interface AiStyleComputeOptions {
  readonly negativePhrases?: readonly string[];
  readonly modelPhrases?: readonly string[];
  /**
   * 每作品基线（D2）：给了就用它的分位算 `voiceDrift`（「像不像你」），
   * `modelDrift` 始终用全局分位（「像不像模型」）。没给时两者退化为同一口径。
   */
  readonly workBaseline?: AiStyleWorkBaseline | null;
  /** 主要人物名（D4）：给了才算 `dialogue_voice_separation`，见 features 同名选项。 */
  readonly characterNames?: readonly string[];
}

function assertFinite(values: readonly number[]): number[] {
  return values.filter((value) => Number.isFinite(value));
}

function sorted(values: readonly number[]): number[] {
  return assertFinite(values).slice().sort((a, b) => a - b);
}

function percentileOf(quantiles: readonly number[] | undefined, value: number): number {
  if (quantiles === undefined || quantiles.length === 0) return 0.5;
  let less = 0;
  let equal = 0;
  for (const item of quantiles) {
    if (item < value) less += 1;
    else if (item === value) equal += 1;
  }
  return (less + equal / 2) / quantiles.length;
}

function quantileSorted(values: readonly number[], q: number): number {
  const data = sorted(values);
  if (data.length === 0) return 0;
  const position = (data.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return data[lower] as number;
  const low = data[lower] as number;
  const high = data[upper] as number;
  return low + (high - low) * (position - lower);
}

/** F1 输入维：所有有方向的特征风险值（0–1 分位）+ 声音偏离，另加一个截距项。 */
export const AI_STYLE_F1_FEATURE_IDS: readonly string[] = [
  ...AI_STYLE_FEATURE_SPECS.filter((spec) => spec.direction !== 'neutral').map((spec) => spec.id),
  'voice_drift',
];

export function f1FeatureVector(
  features: readonly AiStyleFeatureValue[],
  voiceDrift: number,
): Readonly<Record<string, number>> {
  const byId = new Map(features.map((feature) => [feature.spec.id, feature.risk]));
  const vector: Record<string, number> = {};
  for (const id of AI_STYLE_F1_FEATURE_IDS) {
    vector[id] = id === 'voice_drift' ? voiceDrift : byId.get(id) ?? 0.5;
  }
  return vector;
}

function featureValuesForSamples(
  samples: readonly AiStyleSample[],
  options: AiStyleComputeOptions,
): Record<string, number[]> {
  const values = new Map<string, number[]>();
  for (const sample of samples) {
    const raw = computeAiStyleRawFeatures(sample.text, options);
    for (const spec of AI_STYLE_FEATURE_SPECS) {
      const value = raw.values[spec.id];
      if (value !== undefined && Number.isFinite(value)) {
        values.set(spec.id, [...(values.get(spec.id) ?? []), value]);
      }
    }
  }
  return Object.fromEntries([...values].map(([key, list]) => [key, sorted(list)]));
}

export function f1Index(
  model: Pick<AiStyleF1Model, 'weights' | 'intercept'>,
  vector: Readonly<Record<string, number>>,
): number {
  let sum = model.intercept;
  for (const [position, id] of AI_STYLE_F1_FEATURE_IDS.entries()) {
    sum += (model.weights[position] ?? 0) * (vector[id] ?? 0.5);
  }
  return sum;
}

export interface RawRiskResult {
  readonly raw: number;
  readonly profile: AiStyleProfile;
  readonly features: readonly AiStyleFeatureValue[];
}

export function rawRiskFromFeatures(
  values: Readonly<Record<string, number | undefined>>,
  quantiles: Readonly<Record<string, readonly number[]>>,
): RawRiskResult {
  const byDimension = new Map<string, number[]>();
  const deviations: number[] = [];
  const features: AiStyleFeatureValue[] = [];

  for (const spec of AI_STYLE_FEATURE_SPECS) {
    const value = values[spec.id];
    if (value === undefined || !Number.isFinite(value)) continue;
    const percentile = percentileOf(quantiles[spec.id], value);
    deviations.push(Math.abs(percentile - 0.5) * 2);
    if (spec.direction === 'neutral') continue;
    const risk = spec.direction === 'high' ? percentile : 1 - percentile;
    const dimensionFeatures = byDimension.get(spec.dimension) ?? [];
    dimensionFeatures.push(risk);
    byDimension.set(spec.dimension, dimensionFeatures);
    const count = dimensionFeatures.length;
    features.push({
      spec,
      value,
      percentile,
      risk,
      contribution: ((DIMENSION_WEIGHTS[spec.dimension] ?? 0.1) / count) * Math.abs(risk - 0.5) * 2,
    });
  }

  const voiceDrift = deviations.length === 0 ? 0.5 : deviations.reduce((sum, value) => sum + value, 0) / deviations.length;
  const dims = new Map<string, number>();
  for (const [dimension, risks] of byDimension) dims.set(dimension, risks.reduce((sum, value) => sum + value, 0) / risks.length);

  const profile: AiStyleProfile = {
    rhythm: dims.get('rhythm') ?? 0.5,
    lexicon: dims.get('lexicon') ?? 0.5,
    structure: dims.get('structure') ?? 0.5,
    narrative: dims.get('narrative') ?? 0.5,
    fingerprint: dims.get('fingerprint') ?? 0.5,
    voiceDrift,
  };
  dims.set('voiceDrift', voiceDrift);

  let sum = 0;
  let weight = 0;
  for (const [dimension, score] of dims) {
    const dimWeight = DIMENSION_WEIGHTS[dimension] ?? 0;
    sum += score * dimWeight;
    weight += dimWeight;
  }
  return { raw: weight === 0 ? 0.5 : sum / weight, profile, features };
}

export function buildAiStyleBaseline(
  samples: readonly AiStyleSample[],
  options: { readonly corpusHash: string; readonly createdAt?: string; readonly compute?: AiStyleComputeOptions },
): AiStyleBaseline {
  const humans = samples.filter((sample) => sample.label === 'human');
  if (humans.length === 0) throw new Error('人类基线样本数为 0，无法校准');
  const featureQuantiles = featureValuesForSamples(humans, options.compute ?? {});
  const rawScores = humans.map((sample) =>
    rawRiskFromFeatures(computeAiStyleRawFeatures(sample.text, options.compute ?? {}).values, featureQuantiles).raw,
  );
  return {
    version: AI_STYLE_BAND_VERSION,
    method: 'percentile-band-v1',
    corpusHash: options.corpusHash,
    sampleCount: humans.length,
    createdAt: options.createdAt ?? new Date().toISOString(),
    featureQuantiles,
    scoreThresholds: thresholdsFromIndices(rawScores),
  };
}

/**
 * 风险指数 → 0–100 分档：F0 与 F1 共用同一套人类基线锚定（45/55/80 = 人类 P95/P98/P99.5）。
 * 分档语义与「AI 概率」无关，只表示相对作者人类基线的偏离位置。
 */
export function scoreFromIndex(index: number, thresholds: AiStyleScoreThresholds): number {
  const epsilon = 1e-9;
  if (index <= thresholds.p95) return clamp(45 * (index / Math.max(epsilon, thresholds.p95)));
  if (index <= thresholds.p98) return clamp(45 + 10 * ((index - thresholds.p95) / Math.max(epsilon, thresholds.p98 - thresholds.p95)));
  if (index <= thresholds.p995) return clamp(55 + 25 * ((index - thresholds.p98) / Math.max(epsilon, thresholds.p995 - thresholds.p98)));
  if (index <= thresholds.max) return clamp(80 + 20 * ((index - thresholds.p995) / Math.max(epsilon, thresholds.max - thresholds.p995)));
  return 100;
}

export function thresholdsFromIndices(indices: readonly number[]): AiStyleScoreThresholds {
  return {
    p95: quantileSorted(indices, 0.95),
    p98: quantileSorted(indices, 0.98),
    p995: quantileSorted(indices, 0.995),
    max: Math.max(...indices),
  };
}

function clamp(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/**
 * 定论所需的最少中文字数（PRD FR-23「Given 文本 <350 中文字，Then 置信度降为 low，
 * 不单独给出 high 结论」）。低于此值时分数与证据照留，但档位只降不升、封顶为 watch，
 * 下游的自动修订门禁（只看 band）因此不会被一段不足以定论的文本触发。
 */
const MIN_CONCLUSIVE_CHARS = 350;

/**
 * 基线达到这个样本数才算「有结论」的基线（D1 冷启动降级）。
 *
 * 语料还没攒够时，分位本身是噪声：拿 40 段估的 P95 去判 90 分，等于把「基线没建好」
 * 说成「这段文本很像模型」。所以样本不足时档位只降不升、封顶 watch，
 * 并在 warnings 里挂 `baseline_provisional`——先让流程跑起来，但不假装有结论。
 */
export const PROVISIONAL_BASELINE_SAMPLE_COUNT = 300;

function bandForScore(score: number, conclusive: boolean): AiStyleBand {
  if (score >= 80) return conclusive ? 'very_high' : 'watch';
  if (score >= 55) return conclusive ? 'high' : 'watch';
  if (score >= 45) return 'watch';
  return 'low';
}

/** 临时基线：只降不升（high/very_high → watch），low/watch 保持不变。 */
function capForProvisionalBaseline(band: AiStyleBand): AiStyleBand {
  return band === 'high' || band === 'very_high' ? 'watch' : band;
}

function confidenceFor(score: number, charCount: number, sampleCount: number): AiStyleConfidence {
  if (charCount < MIN_CONCLUSIVE_CHARS || sampleCount < 300) return 'low';
  if (score >= 35 && score <= 65) return 'medium';
  return sampleCount >= 1000 ? 'high' : 'medium';
}

function medianFor(quantiles: readonly number[] | undefined): number {
  if (quantiles === undefined || quantiles.length === 0) return 0;
  return quantileSorted(quantiles, 0.5);
}

function phraseSpan(text: string, phrases: readonly string[]): readonly [number, number] | null {
  for (const phrase of phrases) {
    const index = text.indexOf(phrase);
    if (index >= 0) return [index, index + phrase.length];
  }
  return null;
}

function suggestionFor(id: string): string {
  switch (id) {
    case 'sentence_entropy':
    case 'same_len_run':
    case 'sentence_cv':
    case 'narrative_sentence_cv':
      return '拆出 1–2 个短句，避免连续句长落在同一区间。';
    case 'dialogue_sentence_cv':
      return '让对话的句子长短拉开：留几个两三字的应对，别让每句都完整。';
    case 'dialogue_voice_separation':
      return '给每个人一句只有他会说的话（口头禅/句长/是否发问），别让他们共用一套腔调。';
    case 'paragraph_cv':
      return '合并一个过短段落，或把一个长段拆成两个不同节奏的段落。';
    case 'transition_density':
      return '删去显式过渡词，用动作、声音或物件承接场景。';
    case 'abstract_emotion_density':
      return '把抽象情绪改为可见动作、身体反应或具体物件。';
    case 'negative_density':
      return '替换 L5 命中短语，保留含义但改掉现成表达。';
    case 'gram4_repeat':
      return '改写重复四字组或重复意象，避免同一短语回环。';
    case 'summary_ending_rate':
      return '删除段尾总结，用未说出口的动作或未解决细节收束。';
    case 'dialogue_full_sentence_rate':
      return '让人物使用省略、半句、答非所问或口语停顿。';
    case 'dialogue_tag_diversity':
      return '交替使用“说/问/道”外的动作标签，或省略说话人标签。';
    case 'sensory_nonvisual_share':
      return '补入声音、气味、触感或温度，减少纯画面堆叠。';
    case 'model_fingerprint_density':
      return '改掉模型高频结构，保留原意并换成作者常用说法。';
    default:
      return '对照人类基线检查该维度的具体片段。';
  }
}

function evidenceKind(id: string): string {
  switch (id) {
    case 'sentence_cv':
    case 'sentence_entropy':
    case 'same_len_run':
    case 'narrative_sentence_cv':
      return 'sentence_uniformity';
    case 'dialogue_sentence_cv':
      return 'dialogue_flatness';
    case 'transition_density':
    case 'abstract_emotion_density':
    case 'negative_density':
      return 'cliche_density';
    case 'summary_ending_rate':
      return 'summary_ending';
    case 'dialogue_full_sentence_rate':
    case 'dialogue_tag_diversity':
    case 'dialogue_voice_separation':
      return 'dialogue_flatness';
    case 'sensory_nonvisual_share':
      return 'visual_only';
    case 'model_fingerprint_density':
      return 'model_fingerprint';
    default:
      return 'voice_drift';
  }
}

function buildEvidence(
  text: string,
  features: readonly AiStyleFeatureValue[],
  baseline: AiStyleBaseline,
  options: AiStyleComputeOptions,
): AiStyleEvidence[] {
  const ranked = [...features]
    .filter((feature) => feature.spec.direction !== 'neutral')
    .sort((a, b) => b.contribution - a.contribution)
    .slice(0, 3);
  const firstParagraph = /[\s\S]*?\S[\s\S]*/u.exec(text)?.[0] ?? text.slice(0, 80);
  return ranked.map((feature) => {
    let span: readonly [number, number] = [0, Math.min(text.length, firstParagraph.length)];
    let quote = firstParagraph.slice(0, 160);
    const phrasesByKind: Partial<Record<string, readonly string[]>> = {
      transition_density: ['就在这时', '下一秒', '霎时间', '瞬间', '然而', '因此', '与此同时'],
      abstract_emotion_density: ['五味杂陈', '难以言喻', '心中一紧', '无法形容', '空气仿佛凝固'],
      negative_density: options.negativePhrases ?? [],
      model_fingerprint_density: options.modelPhrases ?? [],
    };
    const found = phraseSpan(text, phrasesByKind[feature.spec.id] ?? []);
    if (found !== null) {
      span = found;
      const start = Math.max(0, found[0] - 40);
      quote = text.slice(start, Math.min(text.length, found[1] + 40));
    }
    return {
      kind: evidenceKind(feature.spec.id),
      label: feature.spec.label,
      span,
      quote,
      metric: {
        observed: Math.round(feature.value * 10000) / 10000,
        baselineMedian: medianFor(baseline.featureQuantiles[feature.spec.id]),
        percentile: Math.round(feature.percentile * 1000) / 1000,
        contribution: Math.round(feature.contribution * 1000) / 1000,
      },
      suggestion: suggestionFor(feature.spec.id),
    };
  });
}

export function computeAiStyleReport(
  text: string,
  calibration: AiStyleCalibration,
  options: AiStyleComputeOptions = {},
): AiStyleReport {
  const baseline = calibration.band;
  const rawFeatures = computeAiStyleRawFeatures(text, options);
  const risk = rawRiskFromFeatures(rawFeatures.values, baseline.featureQuantiles);
  // 作品基线只换「声音偏离」这把尺子，分数仍然只由全局基线锚定
  const workBaseline = options.workBaseline ?? null;
  const workRisk =
    workBaseline === null
      ? null
      : rawRiskFromFeatures(rawFeatures.values, workBaseline.featureQuantiles);
  const useF1 = calibration.activeMethod === AI_STYLE_F1_METHOD && calibration.model !== null;
  const model = calibration.model;
  const score = useF1 && model !== null
    ? scoreFromIndex(f1Index(model, f1FeatureVector(risk.features, risk.profile.voiceDrift)), model.thresholds)
    : scoreFromIndex(risk.raw, baseline.scoreThresholds);
  const warnings: string[] = [];
  const conclusive = rawFeatures.charCount >= MIN_CONCLUSIVE_CHARS;
  const provisional = baseline.sampleCount < PROVISIONAL_BASELINE_SAMPLE_COUNT;
  if (!conclusive) warnings.push('text_short');
  if (provisional) warnings.push('baseline_small', 'baseline_provisional');
  if (provisional || !conclusive) warnings.push('confidence_low');
  const band = bandForScore(score, conclusive);
  const round3 = (value: number): number => Math.round(value * 1000) / 1000;
  return {
    version: AI_STYLE_VERSION,
    score,
    band: provisional ? capForProvisionalBaseline(band) : band,
    confidence: confidenceFor(score, rawFeatures.charCount, baseline.sampleCount),
    calibration: {
      version: AI_STYLE_CALIBRATION_VERSION,
      humanBaseline: baseline.corpusHash,
      method: useF1 ? AI_STYLE_F1_METHOD : AI_STYLE_BAND_VERSION,
      corpusHash: calibration.corpusHash,
      sampleCount: calibration.sampleCount,
    },
    profile: {
      rhythm: round3(risk.profile.rhythm),
      lexicon: round3(risk.profile.lexicon),
      structure: round3(risk.profile.structure),
      narrative: round3(risk.profile.narrative),
      fingerprint: round3(risk.profile.fingerprint),
      voiceDrift: round3((workRisk ?? risk).profile.voiceDrift),
      // 「像不像模型」永远是全局口径：作品基线拿来看「像不像你」，不能兼任
      modelDrift: round3(risk.profile.voiceDrift),
    },
    evidence: buildEvidence(text, risk.features, baseline, options),
    warnings,
    workBaseline:
      workBaseline === null
        ? null
        : {
            sampleCount: workBaseline.sampleCount,
            builtAt: workBaseline.builtAt,
            corpusHash: workBaseline.corpusHash,
          },
  };
}
