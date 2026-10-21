/**
 * 评测基线报告（S1-QA-03）。
 *
 * 结论口径（附录 H.5）：每条指标必须给 `pass | fail | observe`。
 * - 数据集与统计函数是**工程事实**，可 pass/fail；
 * - 模型质量类指标在「未跑真实模型 / 未人工评分」时只能写 observe，
 *   不允许用 FakeProvider 的绿灯冒充质量结论。
 */
'use strict';

import {
  CATEGORY_LABELS,
  EVAL_CATEGORIES,
  mechanicalCoverage,
  type DatasetValidation,
  type EvalCase,
} from './dataset';
import { bootstrapMean, mcnemarExact, wilson } from './stats';

export type Conclusion = 'pass' | 'fail' | 'observe';

export interface BaselineRow {
  readonly metric: string;
  readonly observed: string;
  readonly threshold: string;
  readonly conclusion: Conclusion;
  readonly note: string;
}

export interface BaselineReport {
  readonly rows: readonly BaselineRow[];
  readonly markdown: string;
  readonly ok: boolean;
}

function within(value: number, expected: number, tolerance: number): boolean {
  return Math.abs(value - expected) <= tolerance;
}

function statsChecks(): { rows: readonly BaselineRow[]; ok: boolean } {
  const wilsonRef = wilson(60, 100);
  const wilsonOk = within(wilsonRef.low, 0.5020, 0.0006) && within(wilsonRef.high, 0.6906, 0.0006);
  const mcnemarRef = mcnemarExact(10, 2);
  const mcnemarOk = within(mcnemarRef.p, 0.0386, 0.0002);
  const sample = [12, 15, 18, 20, 22, 25, 30, 35];
  const bootA = bootstrapMean(sample, { seed: 42, iterations: 2000 });
  const bootB = bootstrapMean(sample, { seed: 42, iterations: 2000 });
  const bootstrapOk = JSON.stringify(bootA) === JSON.stringify(bootB) && bootA.iterations === 2000;

  return {
    ok: wilsonOk && mcnemarOk && bootstrapOk,
    rows: [
      {
        metric: 'wilson(60,100)',
        observed: `[${wilsonRef.low.toFixed(4)}, ${wilsonRef.high.toFixed(4)}]`,
        threshold: '≈ [0.5020, 0.6906]',
        conclusion: wilsonOk ? 'pass' : 'fail',
        note: '附录 H.2 参考值，容差 ±0.0006',
      },
      {
        metric: 'mcnemar(10,2) p',
        observed: mcnemarRef.p.toFixed(6),
        threshold: '≈ 0.0386',
        conclusion: mcnemarOk ? 'pass' : 'fail',
        note: '双侧精确二项检验，容差 ±0.0002',
      },
      {
        metric: 'bootstrap seed=42 ×2000',
        observed: `mean=${bootA.mean.toFixed(4)} CI=[${bootA.low.toFixed(2)}, ${bootA.high.toFixed(2)}]`,
        threshold: '同 seed 结果完全一致',
        conclusion: bootstrapOk ? 'pass' : 'fail',
        note: 'Mulberry32；两次运行 JSON 相等',
      },
    ],
  };
}

export function buildBaselineReport(
  cases: readonly EvalCase[],
  validation: DatasetValidation,
): BaselineReport {
  const stats = statsChecks();
  const coverage = mechanicalCoverage(cases);
  const minCategory = Math.min(...EVAL_CATEGORIES.map((category) => validation.byCategory[category]));

  const datasetRows: BaselineRow[] = [
    {
      metric: '样本总数',
      observed: String(validation.total),
      threshold: '≥30',
      conclusion: validation.total >= 30 ? 'pass' : 'fail',
      note: '六类样本覆盖 PRD 2.4 / 7.3-D',
    },
    {
      metric: '六类最小样本数',
      observed: String(minCategory),
      threshold: '每类 ≥5',
      conclusion: validation.ok ? 'pass' : 'fail',
      note: EVAL_CATEGORIES.map((category) => `${CATEGORY_LABELS[category]}${String(validation.byCategory[category])}`).join(' / '),
    },
    {
      metric: '机检断言覆盖率',
      observed: `${(coverage * 100).toFixed(1)}%`,
      threshold: '≥80%',
      conclusion: coverage >= 0.8 ? 'pass' : 'fail',
      note: '含 mustInclude/mustNotInclude、长度约束，或 expect=clarify/explicit_error 的样本占比',
    },
  ];

  const observeRows: BaselineRow[] = [
    {
      metric: '模型质量基线（六类 pass 率）',
      observed: '未运行',
      threshold: '回归对比用 McNemar / bootstrap',
      conclusion: 'observe',
      note: '需真实模型 + 人工评分；FakeProvider 结果不构成质量结论',
    },
    {
      metric: '真人感盲评通过率',
      observed: 'n=0',
      threshold: '点估计 ≥60% 且 Wilson CI 下限 ≥50%（n≥100）',
      conclusion: 'observe',
      note: '附录 H.3；样本量未达标前不得写 pass/fail',
    },
    {
      metric: '一致性错误密度',
      observed: '未抽样',
      threshold: '≤1 处/万字，且第 50 章 ≤ 第 10 章 2 倍',
      conclusion: 'observe',
      note: '需 30 章人工抽查（附录 H.4）',
    },
    {
      metric: '档案实体准确率',
      observed: '未抽样',
      threshold: '主要人物三项全对 ≥90%（n=30）',
      conclusion: 'observe',
      note: '依赖真实抽取运行与人工标注',
    },
    {
      metric: '大纲一次可用率',
      observed: '未抽样',
      threshold: '≥60%（n≥30）',
      conclusion: 'observe',
      note: '首版只观察，不作硬门槛',
    },
  ];

  const rows = [...datasetRows, ...stats.rows, ...observeRows];
  const ok = rows.every((row) => row.conclusion !== 'fail');

  const categoryTable = [
    '| 类别 | 样本数 | 门槛 | 结论 |',
    '|---|---|---|---|',
    ...EVAL_CATEGORIES.map(
      (category) =>
        `| ${CATEGORY_LABELS[category]}（${category}） | ${String(validation.byCategory[category])} | ≥5 | ${validation.byCategory[category] >= 5 ? 'PASS' : 'FAIL'} |`,
    ),
  ];

  const metricTable = [
    '| 指标 | 观测值 | 门槛/口径 | 结论 | 说明 |',
    '|---|---|---|---|---|',
    ...rows.map(
      (row) => `| ${row.metric} | ${row.observed} | ${row.threshold} | **${row.conclusion}** | ${row.note} |`,
    ),
  ];

  const markdown = [
    '# 评测基线报告 v1（S1-QA-03）',
    '',
    `- 生成时间：${new Date().toISOString()}`,
    `- 数据集：\`bench/eval/dataset-v1.jsonl\`（${String(validation.total)} 条）`,
    `- 统计函数：\`packages/eval/src/stats.ts\`（wilson / mcnemarExact / bootstrapMean）`,
    `- 总体结论：**${ok ? 'PASS（工程项）' : 'FAIL'}**；模型质量类指标全部为 observe（未跑真实模型/未人工评分）`,
    '',
    '## 1. 六类样本覆盖',
    '',
    ...categoryTable,
    '',
    '## 2. 指标与结论（附录 H.5 口径）',
    '',
    ...metricTable,
    '',
    '## 3. 使用方式',
    '',
    '```bash',
    'pnpm eval   # 校验数据集 + 统计函数参考值，重写本报告',
    '```',
    '',
    '> 回归流程：提示词/模型变更 → 跑同一数据集 → 二分类用 McNemar 精确检验，连续指标用 bootstrap（seed=42, 2000 次）比较；',
    '> 结论字段只允许 `pass | fail | observe`，样本量不足或只有点估计达标时必须写 observe。',
    '',
  ].join('\n');

  return { rows, markdown, ok };
}
