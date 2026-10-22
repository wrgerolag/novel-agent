/**
 * S3-AI-01：文风风险统计函数单测。
 */
import { describe, expect, it } from 'vitest';
import {
  computeStyleMetricsSummary,
  expectedCalibrationError,
  judgeStyleGates,
  judgeStyleRegressions,
  renderStyleReport,
  styleAuc,
  styleTprAtFpr,
} from './aistyle/metrics';
import type { ScoredStyleSample } from './aistyle/metrics';
import { corpusWorks, parseCorpusManifest } from './aistyle/corpus';

function sample(id: string, label: ScoredStyleSample['label'], score: number, workId = 'w1'): ScoredStyleSample {
  return { id, label, score, workId, chars: 1000 };
}

describe('AI 文风风险统计', () => {
  it('AUC：AI 全部高于人类时为 1，全部低于时为 0', () => {
    const good = [sample('h1', 'human', 20), sample('h2', 'human', 30), sample('a1', 'ai', 80), sample('a2', 'ai', 90)];
    const bad = [sample('h1', 'human', 80), sample('h2', 'human', 90), sample('a1', 'ai', 20), sample('a2', 'ai', 30)];
    expect(styleAuc(good)).toBe(1);
    expect(styleAuc(bad)).toBe(0);
  });

  it('TPR@FPR=5% 会按人类误报预算选阈值', () => {
    const samples = [
      sample('h1', 'human', 40),
      sample('h2', 'human', 45),
      sample('h3', 'human', 70),
      sample('a1', 'ai', 55),
      sample('a2', 'ai', 90),
    ];
    expect(styleTprAtFpr(samples, 0.05)).toBe(0.5);
    const better = [
      sample('h1', 'human', 20),
      sample('h2', 'human', 25),
      sample('h3', 'human', 30),
      sample('a1', 'ai', 55),
      sample('a2', 'ai', 90),
    ];
    expect(styleTprAtFpr(better, 0.05)).toBe(1);
  });

  it('ECE 与样本计数能进入汇总', () => {
    const summary = computeStyleMetricsSummary([
      sample('h1', 'human', 10),
      sample('a1', 'ai', 90),
      sample('m1', 'mixed', 60),
    ]);
    expect(summary.aiN).toBe(1);
    expect(summary.humanN).toBe(1);
    expect(summary.mixedN).toBe(1);
    expect(summary.auc).toBe(1);
    expect(expectedCalibrationError([sample('h1', 'human', 10), sample('a1', 'ai', 90)])).toBeCloseTo(0.1, 10);
  });

  it('样本不足时所有门槛只能 observe', () => {
    const samples = [sample('h1', 'human', 10), sample('a1', 'ai', 90)];
    const gates = judgeStyleGates(samples, computeStyleMetricsSummary(samples));
    expect(gates.every((gate) => gate.conclusion === 'observe')).toBe(true);
    expect(gates[0]?.reason).toContain('未达 300');
  });

  it('报告包含指标、结论与免责口径', () => {
    const samples = [sample('h1', 'human', 10), sample('a1', 'ai', 90)];
    const metrics = computeStyleMetricsSummary(samples);
    const markdown = renderStyleReport({
      corpusHash: 'sha256:test',
      generatedAt: '2026-10-22T00:00:00.000Z',
      metrics,
      gates: judgeStyleGates(samples, metrics),
      slices: [],
      sampleCount: samples.length,
    });
    expect(markdown).toContain('AI 文风风险离线评测报告');
    expect(markdown).toContain('observe');
    expect(markdown).toContain('不作为 AI 署名判定或质量验收门槛');
  });
});

describe('P1 回归门禁（相对上一轮，不设绝对分数门槛）', () => {
  const metrics = (
    humanHighRate: number | null,
    tprAt5: number | null,
    ece: number | null,
  ): Pick<ReturnType<typeof computeStyleMetricsSummary>, 'humanHighRate' | 'tprAt5' | 'ece'> => ({
    humanHighRate,
    tprAt5,
    ece,
  });

  it('恰好等于允许幅度算 pass（口径是「不上升 >2pp / 不下降 >5pp」）', () => {
    const rows = judgeStyleRegressions({
      previous: metrics(0.05, 0.6, 0.08),
      current: metrics(0.07, 0.55, 0.12),
      previousCorpusHash: 'sha256:c1',
      currentCorpusHash: 'sha256:c1',
    });
    expect(rows.map((row) => row.conclusion)).toEqual(['pass', 'pass', 'pass']);
  });

  it('超出允许幅度判 fail，并写出实测漂移', () => {
    const rows = judgeStyleRegressions({
      previous: metrics(0.01, 0.7, 0.02),
      current: metrics(0.05, 0.6, 0.09),
      previousCorpusHash: 'sha256:c1',
      currentCorpusHash: 'sha256:c1',
    });
    expect(rows.map((row) => row.conclusion)).toEqual(['fail', 'fail', 'fail']);
    expect(rows[0]?.drift).toBeCloseTo(0.04, 10);
    expect(rows[1]?.drift).toBeCloseTo(-0.1, 10);
  });

  it('语料哈希不同一律 observe，不跨语料比大小', () => {
    const rows = judgeStyleRegressions({
      previous: metrics(0.01, 0.9, 0.01),
      current: metrics(0.4, 0.1, 0.4),
      previousCorpusHash: 'sha256:c1',
      currentCorpusHash: 'sha256:c2',
    });
    expect(rows.every((row) => row.conclusion === 'observe')).toBe(true);
    expect(rows.every((row) => row.reason.includes('语料哈希不同'))).toBe(true);
  });

  it('任一侧指标缺失时 observe，不假装有结论', () => {
    const rows = judgeStyleRegressions({
      previous: metrics(null, 0.6, 0.02),
      current: metrics(0.02, null, 0.03),
    });
    expect(rows.map((row) => row.conclusion)).toEqual(['observe', 'observe', 'pass']);
  });

  it('报告渲染回归表并标注是相对门禁', () => {
    const samples = [sample('h1', 'human', 10), sample('a1', 'ai', 90)];
    const summary = computeStyleMetricsSummary(samples);
    const markdown = renderStyleReport({
      corpusHash: 'sha256:test',
      generatedAt: '2026-10-22T00:00:00.000Z',
      metrics: summary,
      gates: judgeStyleGates(samples, summary),
      slices: [],
      sampleCount: samples.length,
      scoringMethod: 'ai-style-band-v1',
      calibrationNote: 'F1 相对 F0 AUC 0.017 < 0.03，保留 F0',
      regressions: judgeStyleRegressions({
        previous: metrics(0.01, 0.7, 0.02),
        current: metrics(0.05, 0.6, 0.09),
        previousCorpusHash: 'sha256:test',
        currentCorpusHash: 'sha256:test',
      }),
    });
    expect(markdown).toContain('P1 回归门禁');
    expect(markdown).toContain('打分方法：ai-style-band-v1');
    expect(markdown).toContain('保留 F0');
  });
});

describe('文风风险语料 manifest', () => {
  it('拒绝无 AI 或无人类标签的语料', () => {
    expect(() =>
      parseCorpusManifest({
        version: 1,
        hash: 'sha256:x',
        samples: [
          { id: 'h1', label: 'human', workId: 'w1', textFile: 'a.txt' },
          { id: 'm1', label: 'mixed', workId: 'w1', textFile: 'b.txt' },
        ],
      }),
    ).toThrow(/缺少 ai 样本/u);
  });

  it('按 work 返回交叉验证分组', () => {
    const manifest = parseCorpusManifest({
      version: 1,
      hash: 'sha256:x',
      samples: [
        { id: 'h1', label: 'human', workId: 'w2', textFile: 'a.txt' },
        { id: 'a1', label: 'ai', workId: 'w1', textFile: 'b.txt' },
      ],
    });
    expect(corpusWorks(manifest)).toEqual(['w1', 'w2']);
  });
});
