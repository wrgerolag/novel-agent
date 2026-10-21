/**
 * 评测基线生成（S1-QA-03）。
 *
 * 用法：pnpm eval [--dataset=bench/eval/dataset-v1.jsonl] [--out=bench/reports/...md]
 *
 * 行为：解析并校验数据集 → 跑统计函数参考值 → 生成报告（每条结论 pass/fail/observe）。
 * 数据集不合格或统计参考值不符时退出码 1（可进 CI）。
 */
'use strict';

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { buildBaselineReport } from '../packages/eval/src/baseline';
import { parseDataset, validateDataset } from '../packages/eval/src/dataset';

function argOf(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find((item) => item.startsWith(prefix));
  return found === undefined ? fallback : found.slice(prefix.length);
}

const datasetPath = resolve(process.cwd(), argOf('dataset', 'bench/eval/dataset-v1.jsonl'));
const outPath = resolve(
  process.cwd(),
  argOf('out', `bench/reports/${new Date().toISOString().slice(0, 10)}-eval-baseline-v1.md`),
);

const cases = parseDataset(readFileSync(datasetPath, 'utf8'));
const validation = validateDataset(cases);
const report = buildBaselineReport(cases, validation);

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, report.markdown, 'utf8');

process.stdout.write(
  [
    `数据集：${datasetPath}`,
    `样本：${String(validation.total)}（${Object.entries(validation.byCategory)
      .map(([category, count]) => `${category}:${String(count)}`)
      .join(' / ')}）`,
    `报告：${outPath}`,
    '',
    '| 指标 | 观测 | 结论 |',
    '|---|---|---|',
    ...report.rows.map((row) => `| ${row.metric} | ${row.observed} | ${row.conclusion} |`),
    '',
  ].join('\n'),
);

if (!validation.ok) {
  process.stderr.write(`数据集不合格：\n${validation.problems.join('\n')}\n`);
  process.exitCode = 1;
} else if (!report.ok) {
  process.stderr.write('基线报告存在 fail 项，见报告。\n');
  process.exitCode = 1;
} else {
  process.stdout.write('基线生成完成（工程项 pass，模型质量项 observe）。\n');
}
