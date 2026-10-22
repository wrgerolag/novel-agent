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
