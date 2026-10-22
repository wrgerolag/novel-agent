import type { NovelId } from '@novel/shared-types';
import type { ApiResult } from '@novel/server';

/**
 * 评测集、统计函数与基线报告（S1-QA-03）。
 *
 * 约束（架构 §3.2）：只允许依赖 shared-types 与 server 的**类型**，
 * 以 HTTP 客户端方式访问被测系统；**禁止被生产代码依赖**。
 */

export {
  EVAL_CATEGORIES,
  CATEGORY_LABELS,
  mechanicalCoverage,
  parseDataset,
  validateDataset,
} from './dataset';
export type {
  DatasetValidation,
  EvalCase,
  EvalCategory,
  EvalChecks,
  ExpectedBehavior,
  ValidateOptions,
} from './dataset';
export { bootstrapMean, mcnemarExact, wilson, Z_95 } from './stats';
export type {
  BootstrapOptions,
  BootstrapResult,
  Interval,
  McNemarResult,
  ProportionEstimate,
} from './stats';
export { buildBaselineReport } from './baseline';
export type { BaselineReport, BaselineRow, Conclusion } from './baseline';

/** 评测套件 id。 */
export type SuiteId = NovelId;

/** 评测侧复用的 API 结果形状（HTTP 客户端方式，不直连 DB）。 */
export type EvalApiResult<T> = ApiResult<T>;

// ── QA-02 统计规则（附录 H） ──
export {
  cohenKappa,
  consistencyDensity,
  consistencySlope,
  DEFAULT_SEED,
  judgeMetric,
  kappaBootstrapCi,
  METRIC_VERSION,
  renderQa02Report,
} from './qa02';
export type { Ci, MetricJudgement, MetricResult, ProportionInput, Qa02Input, QaConclusion } from './qa02';

// ── QA-02 结果收集器（QA-04/05/06 工作表 → 汇总输入） ──
export {
  buildArchiveMetrics,
  buildBlindReviewMetric,
  buildCalibrationMetrics,
  buildConsistencyMetrics,
  buildRetestKappaMetric,
  collectQa02Input,
  parseAnswerKey,
  parseConsistencyRows,
  parseCsvRows,
  parseCsvTable,
  parseEngineeringJson,
} from './qa02-collect';
export type {
  AnswerKey,
  AnswerKeySegment,
  ChapterConsistency,
  CollectOptions,
  Qa02Sources,
} from './qa02-collect';

// ── QA-04 盲评抽样准备 ──
export { countChars, DEFAULT_SEED_QA04, prepareQa04 } from './qa04-prepare';
export type { PrepareQa04Options, PreparedQa04, PreparedSegment, RawSegment, SegmentSource } from './qa04-prepare';

// ── S3-AI-01 AI 文风风险离线统计 ──
export {
  computeStyleMetricsSummary,
  computeStyleSlices,
  expectedCalibrationError,
  humanConfidenceInterval,
  judgeStyleGate,
  judgeStyleGates,
  judgeStyleRegressions,
  renderStyleReport,
  styleAuc,
  styleAucCi,
  styleTprAtFpr,
} from './aistyle/metrics';
export type {
  ScoredStyleSample,
  StyleGate,
  StyleMetrics,
  StyleRegression,
  StyleRegressionInput,
  StyleSlice,
} from './aistyle/metrics';
export { corpusWorks, parseCorpusManifest } from './aistyle/corpus';
export type { CorpusManifest, CorpusSampleManifest } from './aistyle/corpus';
export {
  ADVERSARIAL_TRANSFORMS,
  renderAdversarialReport,
  summarizeDegradation,
} from './aistyle/adversarial';
export type {
  AdversarialCase,
  AdversarialContext,
  AdversarialTransform,
  BackTranslator,
  DegradationRow,
} from './aistyle/adversarial';
export {
  correlateStyleScores,
  renderStyleCorrelationReport,
  spearman,
} from './aistyle/correlation';
export type {
  StyleCorrelationPair,
  StyleCorrelationResult,
  StyleCorrelationRow,
  StylePromptGroup,
} from './aistyle/correlation';
