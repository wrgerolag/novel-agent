import type { NovelId } from '@novel/shared-types';
import type { ApiResult } from '@novel/server';

/**
 * 评测集、统计函数与回归 runner（架构 §3.2：只允许依赖 shared-types 与 server，
 * 且以 HTTP 客户端方式访问；**禁止被生产代码依赖**）。
 *
 * 骨架期占位：src/stats/*（wilson / mcnemar / bootstrap）、
 * src/{suite,runner,report}.ts 与 fixtures/ 在 S1-QA-03 展开。
 */

/** 评测套件 id。 */
export type SuiteId = NovelId;

/** 评测结论口径（每条样本必须三选一，对齐架构「结论只能 pass/fail/observe」）。 */
export type Conclusion = 'pass' | 'fail' | 'observe';

/** 评测侧复用的 API 结果形状（HTTP 客户端方式，不直连 DB）。 */
export type EvalApiResult<T> = ApiResult<T>;
