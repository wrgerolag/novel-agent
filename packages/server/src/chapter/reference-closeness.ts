/**
 * 「像不像」贴合度闭环（P0-3；设计文档 §5 的 observe 报告）。
 *
 * 此前作者只能靠读感判断"这章像不像那本参考书"——有 AI 文风风险分（像不像模型/像不像自己），
 * 却没有「生成章 vs 参考书声线」的量化反馈。这里补上，且刻意做成**观察态**：
 *
 * - 零模型调用：参考声线档案由 `listRefStyleChunks` 的位置均匀取样块算出，
 *   两边都走 `computeStyleMetrics`（与风格门禁同源，不另立统计口径）；
 * - 不阻断：分数与逐维明细只展示，不进任何门禁、不改采纳可用性；
 * - 不谎报：样本不足 / 正文太短 / 没有文风锚时给明确 verdict 与原因，不硬凑一个分数。
 *
 * 贴合度不是"文本相似度"，不查重、不判抄袭：它只量句长、节奏、对话占比这类
 * **声线统计量**是否落在参考书自身的波动带（P25–P75）内。
 */
'use strict';

import { computeStyleMetrics } from '@novel/ai-engine';

type DimensionKey =
  | 'avgSentenceLen'
  | 'sentenceCv'
  | 'dialogueRatio'
  | 'shortSentenceRate'
  | 'longSentenceRate'
  | 'narrativeCv';

interface DimensionSpec {
  readonly key: DimensionKey;
  readonly label: string;
  readonly weight: number;
  /** 参考样本全同（band 宽为 0）时的最小尺度，避免除零并把微小差异放大成"完全不像"。 */
  readonly minScale: number;
}

/**
 * 六个声线维度与权重。句长/起伏/对话是主声线，占 65%；
 * 短长句比例与叙述节奏作辅助证据，避免"平均句长一样但一水儿短句"被判成贴合。
 */
export const CLOSENESS_DIMENSIONS: readonly DimensionSpec[] = [
  { key: 'avgSentenceLen', label: '平均句长', weight: 0.25, minScale: 4 },
  { key: 'sentenceCv', label: '句长起伏', weight: 0.2, minScale: 0.12 },
  { key: 'dialogueRatio', label: '对话占比', weight: 0.2, minScale: 0.08 },
  { key: 'shortSentenceRate', label: '短句比例', weight: 0.1, minScale: 0.1 },
  { key: 'longSentenceRate', label: '长句比例', weight: 0.1, minScale: 0.1 },
  { key: 'narrativeCv', label: '叙述节奏', weight: 0.15, minScale: 0.12 },
];

/** 少于这个样本段数，分位数就是噪声，不给"有结论"的分数。 */
export const CLOSENESS_MIN_SAMPLES = 3;
/** 与 `band.ts` 的 MIN_CONCLUSIVE_CHARS 同口径：短正文不单独下结论。 */
export const CLOSENESS_MIN_CHAPTER_CHARS = 350;
/** 参考样本块至少要这么长才纳入声线档案（与 `listRefStyleChunks` 的 minChars 同口径）。 */
export const CLOSENESS_MIN_SAMPLE_CHARS = 120;

export type ClosenessVerdict = 'close' | 'drift' | 'far' | 'insufficient' | 'no_anchor';

export interface ClosenessDimensionView {
  readonly key: DimensionKey;
  readonly label: string;
  /** 参考书中位数。 */
  readonly reference: number;
  /** 本章观测值。 */
  readonly chapter: number;
  /** 参考书自身 P25–P75 波动带。 */
  readonly bandLow: number;
  readonly bandHigh: number;
  /** 本章是否落在参考书波动带内。 */
  readonly inBand: boolean;
  /** 该维贴合度 0–1。 */
  readonly closeness: number;
}

export interface StyleClosenessReport {
  readonly targetRefId: string | null;
  readonly targetRefTitle: string;
  readonly sampleCount: number;
  /** 综合贴合度 0–100；不可下结论时为 null。 */
  readonly score: number | null;
  readonly verdict: ClosenessVerdict;
  readonly dimensions: readonly ClosenessDimensionView[];
  readonly note: string;
}

interface SampleVector {
  readonly charCount: number;
  readonly values: Readonly<Record<DimensionKey, number>>;
}

function vectorOf(text: string): SampleVector {
  const m = computeStyleMetrics(text).metrics;
  return {
    charCount: m.charCount,
    values: {
      avgSentenceLen: m.avgSentenceLen,
      sentenceCv: m.sentenceCv,
      dialogueRatio: m.dialogueRatio,
      shortSentenceRate: m.shortSentenceRate,
      longSentenceRate: m.longSentenceRate,
      narrativeCv: m.narrativeCv,
    },
  };
}

function quantileSorted(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const position = (values.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return values[lower] ?? 0;
  const low = values[lower] ?? 0;
  const high = values[upper] ?? 0;
  return low + (high - low) * (position - lower);
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export interface ClosenessInput {
  readonly chapterText: string;
  /** 参考书位置均匀取样的原文块（未被截断到样本长度，统计口径才稳）。 */
  readonly referenceSamples: readonly string[];
  /** 当前融合方案的文风锚；null = 无锚，直接给 no_anchor。 */
  readonly targetRefId: string | null;
  readonly targetRefTitle: string;
}

/**
 * 生成章 vs 参考书声线 → 逐维距离 + 综合贴合度。
 *
 * 尺度取「参考书自身 IQR、相对中位数的 15%、维度最小尺度」三者最大值：
 * 参考书本来句长就忽长忽短时，不该因为本章落在它的长句段就判不像。
 */
export function computeReferenceCloseness(input: ClosenessInput): StyleClosenessReport {
  const empty = { targetRefId: input.targetRefId, targetRefTitle: input.targetRefTitle, sampleCount: 0 };
  if (input.targetRefId === null) {
    return {
      ...empty,
      score: null,
      verdict: 'no_anchor',
      dimensions: [],
      note: '当前没有文风锚：尚未采用融合方案，或采用的方案只借结构/设定、没指定文风书。指定 style 角色后才有可对照的声线。',
    };
  }

  const chapter = vectorOf(input.chapterText);
  const samples = input.referenceSamples
    .map(vectorOf)
    .filter((sample) => sample.charCount >= CLOSENESS_MIN_SAMPLE_CHARS);

  if (samples.length < CLOSENESS_MIN_SAMPLES || chapter.charCount < CLOSENESS_MIN_CHAPTER_CHARS) {
    const reasons: string[] = [];
    if (samples.length < CLOSENESS_MIN_SAMPLES) {
      reasons.push(`参考书可用样本只有 ${String(samples.length)} 段（需 ≥${String(CLOSENESS_MIN_SAMPLES)} 段）`);
    }
    if (chapter.charCount < CLOSENESS_MIN_CHAPTER_CHARS) {
      reasons.push(`本章正文 ${String(chapter.charCount)} 字（需 ≥${String(CLOSENESS_MIN_CHAPTER_CHARS)} 字）`);
    }
    return {
      ...empty,
      sampleCount: samples.length,
      score: null,
      verdict: 'insufficient',
      dimensions: [],
      note: `样本不足，不给结论：${reasons.join('；')}。`,
    };
  }

  const dimensions: ClosenessDimensionView[] = CLOSENESS_DIMENSIONS.map((spec) => {
    const sorted = samples.map((sample) => sample.values[spec.key]).slice().sort((a, b) => a - b);
    const median = quantileSorted(sorted, 0.5);
    const bandLow = quantileSorted(sorted, 0.25);
    const bandHigh = quantileSorted(sorted, 0.75);
    const scale = Math.max(bandHigh - bandLow, Math.abs(median) * 0.15, spec.minScale);
    const observed = chapter.values[spec.key];
    return {
      key: spec.key,
      label: spec.label,
      reference: round4(median),
      chapter: round4(observed),
      bandLow: round4(bandLow),
      bandHigh: round4(bandHigh),
      inBand: observed >= bandLow && observed <= bandHigh,
      closeness: round4(clamp01(1 - Math.abs(observed - median) / (2 * scale))),
    };
  });

  const weightSum = CLOSENESS_DIMENSIONS.reduce((sum, spec) => sum + spec.weight, 0);
  const weighted = dimensions.reduce(
    (sum, dim, index) => sum + dim.closeness * (CLOSENESS_DIMENSIONS[index]?.weight ?? 0),
    0,
  );
  const score = Math.round((100 * weighted) / weightSum);
  const verdict: ClosenessVerdict = score >= 70 ? 'close' : score >= 45 ? 'drift' : 'far';
  const inBandCount = dimensions.filter((dim) => dim.inBand).length;
  return {
    ...empty,
    sampleCount: samples.length,
    score,
    verdict,
    dimensions,
    note: `与《${input.targetRefTitle}》的 ${String(samples.length)} 段位置均匀取样对比：${String(inBandCount)}/${String(dimensions.length)} 维落在参考书波动带内。分数只作观察，不拦截采纳与定稿。`,
  };
}
