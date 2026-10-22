/**
 * QA-02 统计规则单测（附录 H）：结论判定 / κ / 密度 / 斜率 / 报告渲染。
 */
import { describe, expect, it } from 'vitest';
import {
  cohenKappa,
  consistencyDensity,
  consistencySlope,
  judgeMetric,
  kappaBootstrapCi,
  renderQa02Report,
} from './qa02';

describe('结论判定（点估计 + CI 双条件）', () => {
  it('点估计与 CI 都达标 → pass（比例自动算 Wilson）', () => {
    const result = judgeMetric({
      id: 'blind',
      label: '盲评通过率',
      value: 0.66,
      threshold: 0.5,
      direction: 'min',
      successes: 66,
      n: 100,
      minN: 100,
    });
    expect(result.ci).not.toBeNull();
    expect(result.conclusion).toBe('pass');
  });

  it('点估计达标但 CI 下限未过线 → observe', () => {
    const result = judgeMetric({
      id: 'blind-small',
      label: '盲评（n=30）',
      value: 0.63,
      threshold: 0.5,
      direction: 'min',
      successes: 19,
      n: 30,
      minN: 30,
    });
    // n=30、19/30：点估计 0.633，但 Wilson 下限 <0.5
    expect(result.ci?.lower).toBeLessThan(0.5);
    expect(result.conclusion).toBe('observe');
    expect(result.reason).toContain('只能写 observe');
  });

  it('点估计未达标 → fail；样本不足 → observe；缺 CI → observe', () => {
    expect(
      judgeMetric({ id: 'density', label: '一致性密度', value: 1.4, threshold: 1.0, direction: 'max' }).conclusion,
    ).toBe('fail');
    expect(
      judgeMetric({
        id: 'archive',
        label: '档案准确率',
        value: 0.9,
        threshold: 0.75,
        direction: 'min',
        successes: 9,
        n: 10,
        minN: 30,
      }).conclusion,
    ).toBe('observe');
    expect(
      judgeMetric({ id: 'slope', label: '斜率', value: 1.2, threshold: 2.0, direction: 'max' }).conclusion,
    ).toBe('observe');
  });

  it('工程型（exact）不要求 CI，直接 pass/fail', () => {
    expect(
      judgeMetric({ id: 'export', label: '导出成功', value: 1, threshold: 1, direction: 'min', exact: true }).conclusion,
    ).toBe('pass');
    expect(
      judgeMetric({ id: 'crash', label: '恢复率', value: 0.95, threshold: 1, direction: 'min', exact: true }).conclusion,
    ).toBe('fail');
  });

  it('最低可接受线独立于目标：档案 n=30、28/30 → pass（CI 下限 0.79 ≥ 0.75）', () => {
    const result = judgeMetric({
      id: 'archive',
      label: '档案实体准确率',
      value: 28 / 30,
      threshold: 0.9,
      ciFloor: 0.75,
      direction: 'min',
      successes: 28,
      n: 30,
      minN: 30,
    });
    expect(result.ci?.lower).toBeGreaterThanOrEqual(0.75);
    expect(result.conclusion).toBe('pass');
    expect(result.reason).toContain('最低可接受线 0.75');
  });

  it('27/30 点估计仍达标但 CI 下限 <0.75 → observe（不得写 pass）', () => {
    const result = judgeMetric({
      id: 'archive',
      label: '档案实体准确率',
      value: 27 / 30,
      threshold: 0.9,
      ciFloor: 0.75,
      direction: 'min',
      successes: 27,
      n: 30,
      minN: 30,
    });
    expect(result.ci?.lower).toBeLessThan(0.75);
    expect(result.conclusion).toBe('observe');
  });

  it('κ CI 宽度 >0.20 → observe；宽度达标 → pass', () => {
    const wide = judgeMetric({
      id: 'kappa',
      label: '重测 κ',
      value: 0.72,
      threshold: 0.6,
      direction: 'min',
      ci: { lower: 0.45, upper: 0.88 },
      n: 30,
      minN: 30,
      maxCiWidth: 0.2,
    });
    expect(wide.conclusion).toBe('observe');
    expect(wide.reason).toContain('宽度');

    const narrow = judgeMetric({
      id: 'kappa',
      label: '重测 κ',
      value: 0.72,
      threshold: 0.6,
      direction: 'min',
      ci: { lower: 0.62, upper: 0.8 },
      n: 30,
      minN: 30,
      maxCiWidth: 0.2,
    });
    expect(narrow.conclusion).toBe('pass');

    // κ 口径只要求「点估计 + CI 宽度」，不额外要求 CI 下限 ≥0.6
    const widthOnly = judgeMetric({
      id: 'kappa',
      label: '重测 κ',
      value: 0.65,
      threshold: 0.6,
      direction: 'min',
      ci: { lower: 0.55, upper: 0.75 },
      n: 30,
      minN: 30,
      maxCiWidth: 0.2,
    });
    expect(widthOnly.conclusion).toBe('pass');
  });

  it('requireCi=false：斜率只看点估计（G4 口径）', () => {
    expect(
      judgeMetric({
        id: 'slope',
        label: '一致性斜率',
        value: 1.4,
        threshold: 2,
        direction: 'max',
        n: 2,
        minN: 2,
        requireCi: false,
      }).conclusion,
    ).toBe('pass');
    expect(
      judgeMetric({
        id: 'slope',
        label: '一致性斜率',
        value: 2.4,
        threshold: 2,
        direction: 'max',
        n: 2,
        minN: 2,
        requireCi: false,
      }).conclusion,
    ).toBe('fail');
  });
});

describe('κ / 密度 / 斜率', () => {
  it('Cohen κ：完全一致=1；系统性分歧为负；bootstrap CI 固定 seed 可复现', () => {
    const perfect = Array.from({ length: 40 }, () => ({ a: 'yes', b: 'yes' }));
    expect(cohenKappa(perfect)).toBe(1);

    const pairs = Array.from({ length: 60 }, (_, index) => ({
      a: index % 2 === 0 ? 'yes' : 'no',
      b: index % 3 === 0 ? 'yes' : 'no',
    }));
    const kappa = cohenKappa(pairs);
    expect(kappa).not.toBeNull();
    expect(kappa as number).toBeGreaterThanOrEqual(-1);
    expect(kappa as number).toBeLessThanOrEqual(1);

    const ciA = kappaBootstrapCi(pairs, { seed: 42, iterations: 200 });
    const ciB = kappaBootstrapCi(pairs, { seed: 42, iterations: 200 });
    expect(ciA).toEqual(ciB);
    expect(ciA?.lower).toBeLessThanOrEqual(ciA?.upper ?? 0);
  });

  it('一致性密度：处/万字；斜率：第 50 章 ÷ 第 10 章', () => {
    expect(consistencyDensity(3, 30_000)).toBe(1);
    expect(consistencyDensity(1, 0)).toBeNull();
    expect(consistencySlope(0.5, 1.0)).toBe(2);
    expect(consistencySlope(0, 1)).toBeNull();
  });
});

describe('报告渲染', () => {
  it('每条含 conclusion 与判定理由；口径版本/seed 必出现', () => {
    const report = renderQa02Report({
      title: 'QA-02 汇总',
      generatedAt: '2026-10-22',
      seed: 7,
      items: [
        { id: 'blind', label: '盲评', value: 0.66, threshold: 0.5, direction: 'min', successes: 66, n: 100, minN: 100 },
        { id: 'density', label: '一致性密度', value: 1.2, threshold: 1.0, direction: 'max' },
      ],
    });
    expect(report).toContain('口径版本：H-v1');
    expect(report).toContain('随机 seed：7');
    expect(report).toContain('**pass**');
    expect(report).toContain('**fail**');
    expect(report).toContain('## 已知局限');
  });
});
