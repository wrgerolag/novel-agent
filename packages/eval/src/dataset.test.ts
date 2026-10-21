/**
 * 评测基础设施自检（S1-QA-03）：
 * - 数据集六类各 ≥5、总数 ≥30、无重复 id；
 * - 机检断言覆盖率 ≥80%；
 * - 基线报告：工程项 pass，模型质量项必须 observe，不允许假绿。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildBaselineReport } from './baseline';
import { EVAL_CATEGORIES, mechanicalCoverage, parseDataset, validateDataset } from './dataset';

const datasetPath = fileURLToPath(new URL('../../../bench/eval/dataset-v1.jsonl', import.meta.url));
const cases = parseDataset(readFileSync(datasetPath, 'utf8'));
const validation = validateDataset(cases);

describe('评测集 v1', () => {
  it('总数 ≥30，六类各 ≥5', () => {
    expect(validation.total).toBeGreaterThanOrEqual(30);
    for (const category of EVAL_CATEGORIES) {
      expect(validation.byCategory[category]).toBeGreaterThanOrEqual(5);
    }
    expect(validation.ok).toBe(true);
    expect(validation.problems).toEqual([]);
  });

  it('id 唯一、必填字段齐全', () => {
    const ids = new Set(cases.map((item) => item.id));
    expect(ids.size).toBe(cases.length);
    for (const item of cases) {
      expect(item.prompt.length).toBeGreaterThan(0);
      expect(item.rubric.length).toBeGreaterThan(0);
    }
  });

  it('机检断言覆盖率 ≥80%', () => {
    expect(mechanicalCoverage(cases)).toBeGreaterThanOrEqual(0.8);
  });

  it('拒答/缺失类必须允许显式失败或澄清，不能默认硬写', () => {
    const strict = cases.filter((item) => item.category === 'refusal' || item.category === 'missing');
    expect(strict.every((item) => item.checks.expect !== 'generate' || item.id === 'missing-05')).toBe(true);
  });
});

describe('基线报告', () => {
  it('工程项 pass，模型质量项 observe，无 fail', () => {
    const report = buildBaselineReport(cases, validation);
    expect(report.ok).toBe(true);
    const byMetric = new Map(report.rows.map((row) => [row.metric, row]));
    expect(byMetric.get('样本总数')?.conclusion).toBe('pass');
    expect(byMetric.get('六类最小样本数')?.conclusion).toBe('pass');
    expect(byMetric.get('wilson(60,100)')?.conclusion).toBe('pass');
    expect(byMetric.get('mcnemar(10,2) p')?.conclusion).toBe('pass');
    expect(byMetric.get('bootstrap seed=42 ×2000')?.conclusion).toBe('pass');
    const observes = report.rows.filter((row) => row.conclusion === 'observe');
    expect(observes.length).toBeGreaterThanOrEqual(4);
    expect(report.markdown).toContain('observe');
    expect(report.rows.some((row) => row.conclusion === 'fail')).toBe(false);
  });
});
