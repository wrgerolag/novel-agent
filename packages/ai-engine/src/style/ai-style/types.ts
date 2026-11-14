/**
 * AI 文风风险类型（S3-AI-01；架构 ADR-23 / PRD FR-23）。
 *
 * 口径：**不是 AI 署名判定，不输出「AI 生成概率」**。分数只表示「相对作者人类基线，
 * 文本在节奏/用词/结构/叙事/指纹上的偏离程度」。
 */
'use strict';

export const AI_STYLE_VERSION = 'ai-style-v1' as const;
export const AI_STYLE_FEATURE_VERSION = 'ai-style-features-v1' as const;
export const AI_STYLE_LEXICON_VERSION = 'ai-style-lexicon-v1' as const;
export const AI_STYLE_BAND_VERSION = 'ai-style-band-v1' as const;
export const AI_STYLE_CALIBRATION_VERSION = 'ai-style-calibration-v1' as const;
export const AI_STYLE_F1_METHOD = 'f1-logistic-v1' as const;
/** F1 相对 F0 的最小 AUC 增量：不足则保留 F0（ADR-23 推翻条件 ②）。 */
export const AI_STYLE_F1_MIN_GAIN = 0.03;

export type AiStyleScoringMethod = typeof AI_STYLE_BAND_VERSION | typeof AI_STYLE_F1_METHOD;

export type AiStyleDimension = 'rhythm' | 'lexicon' | 'structure' | 'narrative' | 'fingerprint' | 'voiceDrift';
export type AiStyleDirection = 'high' | 'low' | 'neutral';
export type AiStyleBand = 'low' | 'watch' | 'high' | 'very_high';
export type AiStyleConfidence = 'low' | 'medium' | 'high';
export type AiStyleLabel = 'human' | 'ai' | 'mixed' | 'humanized' | 'polished';

export interface AiStyleFeatureSpec {
  readonly id: string;
  readonly label: string;
  readonly dimension: AiStyleDimension;
  readonly direction: AiStyleDirection;
}

export interface AiStyleFeatureValue {
  readonly spec: AiStyleFeatureSpec;
  readonly value: number;
  readonly percentile: number;
  readonly risk: number;
  readonly contribution: number;
}

export interface AiStyleRawFeatures {
  readonly version: typeof AI_STYLE_FEATURE_VERSION;
  readonly lexiconVersion: typeof AI_STYLE_LEXICON_VERSION;
  readonly charCount: number;
  readonly sentenceCount: number;
  readonly paragraphCount: number;
  readonly values: Readonly<Record<string, number | undefined>>;
}

export interface AiStyleScoreThresholds {
  readonly p95: number;
  readonly p98: number;
  readonly p995: number;
  readonly max: number;
}

export interface AiStyleEvidence {
  readonly kind: string;
  readonly label: string;
  readonly span: readonly [number, number];
  readonly quote: string;
  readonly metric: {
    readonly observed: number;
    readonly baselineMedian: number;
    readonly percentile: number;
    readonly contribution: number;
  };
  readonly suggestion: string;
}

export interface AiStyleProfile {
  readonly rhythm: number;
  readonly lexicon: number;
  readonly structure: number;
  readonly narrative: number;
  readonly fingerprint: number;
  /**
   * 声音偏离（D2）：**相对作者自己的作品基线**——「像不像你」。
   * 没建作品基线时退化为全局基线口径（与改动前一致）。
   */
  readonly voiceDrift: number;
  /**
   * 模型偏离（D2）：**相对全局人类基线**——「像不像模型」。
   * 与 voiceDrift 分开，是因为「换了模型导致整体漂移」和「作者本人换了笔法」
   * 在混算时会互相抵消，两个分数都变得没信息量。
   */
  readonly modelDrift?: number;
}

export interface AiStyleReport {
  readonly version: typeof AI_STYLE_VERSION;
  readonly score: number;
  readonly band: AiStyleBand;
  readonly confidence: AiStyleConfidence;
  readonly calibration: {
    readonly version: typeof AI_STYLE_CALIBRATION_VERSION;
    readonly humanBaseline: string;
    readonly method: AiStyleScoringMethod;
    readonly corpusHash: string;
    readonly sampleCount: number;
  };
  readonly profile: AiStyleProfile;
  readonly evidence: readonly AiStyleEvidence[];
  readonly warnings: readonly string[];
  /**
   * 本次判级用的作品基线状态（D2）。没有作品基线时为 null——UI 据此显示
   * 「还没建本书基线，voiceDrift 暂用全局口径」。
   */
  readonly workBaseline?: {
    readonly sampleCount: number;
    readonly builtAt: string;
    readonly corpusHash: string;
  } | null;
}

/**
 * 每作品文风基线（D2）：只用作者**自己写过的章**算分位。
 *
 * 用途只有一个：把 voiceDrift 从「像不像人类」改成「像不像你」。
 * 污染防护：`origin='ai'` 的章一律不进（否则基线会向模型收敛，这是最隐蔽的失败模式）。
 */
export interface AiStyleWorkBaseline {
  readonly version: typeof AI_STYLE_BAND_VERSION;
  readonly method: 'percentile-band-v1';
  readonly workId: string;
  readonly corpusHash: string;
  readonly sampleCount: number;
  readonly builtAt: string;
  readonly featureQuantiles: Readonly<Record<string, readonly number[]>>;
  /** 建基线时各来源章的分布（作者手写 / 导入 / 高改动混合），供 UI 说明「用了哪些章」。 */
  readonly sources?: Readonly<Record<string, number>>;
}

export interface AiStyleBaseline {
  readonly version: typeof AI_STYLE_BAND_VERSION;
  readonly method: 'percentile-band-v1';
  readonly corpusHash: string;
  readonly sampleCount: number;
  readonly createdAt: string;
  readonly featureQuantiles: Readonly<Record<string, readonly number[]>>;
  readonly scoreThresholds: AiStyleScoreThresholds;
}

/**
 * F1 浅层逻辑回归（ADR-23 决策 3）。
 *
 * 权重来自「人类 vs AI 标注语料」的按作品留一交叉验证，非负；`intercept + Σ w·risk`
 * 只是**单调风险指数**，分档仍锚定作者人类基线，因此它不是「AI 生成概率」。
 */
export interface AiStyleF1Model {
  readonly method: typeof AI_STYLE_F1_METHOD;
  readonly featureIds: readonly string[];
  readonly weights: readonly number[];
  readonly intercept: number;
  readonly thresholds: AiStyleScoreThresholds;
}

export interface AiStyleCvFold {
  readonly workId: string;
  readonly n: number;
  readonly aucF0: number | null;
  readonly aucF1: number | null;
}

export interface AiStyleCrossValidation {
  readonly works: number;
  readonly humanN: number;
  readonly aiN: number;
  readonly aucF0: number | null;
  readonly aucF1: number | null;
  readonly deltaAuc: number | null;
  readonly minGain: number;
  readonly enabled: boolean;
  readonly note: string;
  readonly perWork: readonly AiStyleCvFold[];
}

/** 版本化校准文件（`calibration-v1.json`）：F0 基线 + 可选 F1 模型 + 启用裁决。 */
export interface AiStyleCalibration {
  readonly version: typeof AI_STYLE_CALIBRATION_VERSION;
  readonly corpusHash: string;
  readonly sampleCount: number;
  readonly createdAt: string;
  readonly band: AiStyleBaseline;
  readonly model: AiStyleF1Model | null;
  readonly activeMethod: AiStyleScoringMethod;
  readonly cv: AiStyleCrossValidation;
}

export interface AiStyleSample {
  readonly id: string;
  readonly label: AiStyleLabel;
  readonly workId: string;
  readonly genre?: string;
  readonly model?: string;
  readonly promptVersion?: string;
  readonly text: string;
}

export interface AiStyleScoredSample {
  readonly id: string;
  readonly label: AiStyleLabel;
  readonly workId: string;
  readonly chars: number;
  readonly score: number;
  readonly band: AiStyleBand;
  readonly method: AiStyleScoringMethod;
  readonly model?: string;
  readonly genre?: string;
  readonly promptVersion?: string;
}
