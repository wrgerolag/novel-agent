/**
 * AI 文风风险（S3-AI-01 / S3-AI-02；PRD FR-23 / 架构 ADR-23）。
 *
 * 本模块只输出「相对作者人类基线的文风风险」，不输出 authorship 或 AI 概率。
 */
'use strict';

export { AI_STYLE_FEATURE_SPECS, computeAiStyleRawFeatures, splitParagraphs } from './features';
export {
  AI_STYLE_F1_FEATURE_IDS,
  PROVISIONAL_BASELINE_SAMPLE_COUNT,
  buildAiStyleBaseline,
  computeAiStyleReport,
  f1FeatureVector,
  f1Index,
  rawRiskFromFeatures,
  scoreFromIndex,
  thresholdsFromIndices,
} from './band';
export type { AiStyleComputeOptions, RawRiskResult } from './band';
export {
  WORK_BASELINE_MIN_SAMPLES,
  buildAiStyleCalibration,
  buildWorkBaseline,
  fitNonNegativeLogistic,
  rankAuc,
} from './calibrate';
export type { AiStyleCalibrateOptions } from './calibrate';
export { scoreAiStyleSamples } from './evaluate';
export type { AiStyleScoreInput } from './evaluate';
export { AI_STYLE_LEXICON } from './lexicon';
export { quickStyleSignals, SHORT_SENTENCE_CHARS, SAME_LEN_BAND } from './quick-diagnostics';
export type { QuickStyleSignals } from './quick-diagnostics';
export {
  AI_STYLE_BAND_VERSION,
  AI_STYLE_CALIBRATION_VERSION,
  AI_STYLE_F1_METHOD,
  AI_STYLE_F1_MIN_GAIN,
  AI_STYLE_FEATURE_VERSION,
  AI_STYLE_LEXICON_VERSION,
  AI_STYLE_VERSION,
} from './types';
export type {
  AiStyleBand,
  AiStyleBaseline,
  AiStyleCalibration,
  AiStyleConfidence,
  AiStyleCvFold,
  AiStyleCrossValidation,
  AiStyleDimension,
  AiStyleDirection,
  AiStyleEvidence,
  AiStyleF1Model,
  AiStyleFeatureSpec,
  AiStyleFeatureValue,
  AiStyleLabel,
  AiStyleProfile,
  AiStyleRawFeatures,
  AiStyleReport,
  AiStyleSample,
  AiStyleScoreThresholds,
  AiStyleScoredSample,
  AiStyleScoringMethod,
  AiStyleWorkBaseline,
} from './types';
