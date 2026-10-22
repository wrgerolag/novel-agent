/**
 * S3-AI-01：文风风险统计函数单测。
 */
import { describe, expect, it } from 'vitest';
import {
  ADVERSARIAL_TRANSFORMS,
  backTranslate,
  computeStyleMetricsSummary,
  correlateStyleScores,
  expectedCalibrationError,
  judgeStyleGates,
  judgeStyleRegressions,
  renderAdversarialReport,
  renderStyleCorrelationReport,
  renderStyleReport,
  spearman,
  styleAuc,
  styleTprAtFpr,
  summarizeDegradation,
} from './aistyle';
import type { ScoredStyleSample, StyleCorrelationRow } from './aistyle';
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

describe('对抗集（S3-AI-03 ⑤）', () => {
  const AI_TEXT = `她看见雨落在青石板上。她看见风吹过长巷里。她看见灯影落在桌边。

就在这时，她心中五味杂陈。空气仿佛凝固了。她知道，从这一刻起，一切都不同了。`;
  const DONOR = '老周把信推到桌边，指尖沿着潮湿的木面滑了半寸。\n\n沈砚数着檐下的水，碗底剩一层冷茶。';

  it('每个变换都是确定性纯函数：同输入同输出', () => {
    for (const [name, transform] of Object.entries(ADVERSARIAL_TRANSFORMS)) {
      const first = transform(AI_TEXT, { donor: DONOR, seed: 3 });
      const second = transform(AI_TEXT, { donor: DONOR, seed: 3 });
      expect(first, name).toBe(second);
    }
  });

  it('humanizer 确实把套话摘掉（否则对抗集只是自娱自乐）', () => {
    const attacked = ADVERSARIAL_TRANSFORMS.humanizer?.(AI_TEXT, {});
    expect(attacked).toBeDefined();
    expect(attacked).not.toContain('就在这时');
    expect(attacked).not.toContain('五味杂陈');
    expect(attacked).not.toContain('空气仿佛凝固');
    expect(attacked).not.toContain('从这一刻起');
  });

  it('翻译回译走两跳组合；空结果明确报错而不是静默返回空', async () => {
    const calls: string[] = [];
    const translator = {
      name: 'stub',
      async toPivot(text: string) {
        calls.push('to');
        return `[${text}]`;
      },
      async fromPivot(text: string) {
        calls.push('from');
        return text.replace('[', '').replace(']', '');
      },
    };
    const restored = await backTranslate('雨停了。', translator);
    expect(restored).toBe('雨停了。');
    expect(calls).toEqual(['to', 'from']);

    await expect(backTranslate('雨停了。', {
      name: 'broken',
      async toPivot() {
        return '';
      },
      async fromPivot(text: string) {
        return text;
      },
    })).rejects.toThrow(/中介文本为空/u);
  });

  it('退化聚合给出均值差、仍 ≥55 比例与掉分数', () => {
    const rows = summarizeDegradation([
      { sampleId: 'a1', transform: 'synonyms', before: 90, after: 70, beforeBand: 'very_high', afterBand: 'high' },
      { sampleId: 'a2', transform: 'synonyms', before: 80, after: 82, beforeBand: 'very_high', afterBand: 'very_high' },
      { sampleId: 'a3', transform: 'rewrite', before: 60, after: 40, beforeBand: 'high', afterBand: 'low' },
    ]);
    const synonyms = rows.find((row) => row.transform === 'synonyms');
    expect(synonyms?.meanBefore).toBe(85);
    expect(synonyms?.meanAfter).toBe(76);
    expect(synonyms?.delta).toBe(-9);
    expect(synonyms?.keptHighRate).toBe(1);
    expect(synonyms?.downgraded).toBe(1);
    const rewrite = rows.find((row) => row.transform === 'rewrite');
    expect(rewrite?.keptHighRate).toBe(0);
  });

  it('报告声明「不设掉点门禁」并标注风格模仿只是近似', () => {
    const markdown = renderAdversarialReport({
      corpusHash: 'sha256:adv',
      generatedAt: '2026-10-22T00:00:00.000Z',
      scoringMethod: 'ai-style-band-v1',
      rows: summarizeDegradation([
        { sampleId: 'a1', transform: 'synonyms', before: 90, after: 70, beforeBand: 'very_high', afterBand: 'high' },
      ]),
      skipped: ['back_translation（需外部翻译器）'],
    });
    expect(markdown).toContain('对抗退化报告');
    expect(markdown).toContain('不设「不掉点」门禁');
    expect(markdown).toContain('不可据此解读为「已能绕过」');
    expect(markdown).toContain('back_translation');
  });
});

describe('风险分与修改率/盲评关联（S3-AI-03 ⑥）', () => {
  function row(chapterNo: number, score: number, overrides: Partial<StyleCorrelationRow> = {}): StyleCorrelationRow {
    return {
      chapterNo,
      workId: 'w1',
      score,
      band: score >= 55 ? 'high' : 'low',
      modificationRate: null,
      blindRating: null,
      ...overrides,
    };
  }

  it('Spearman：同序为 1、逆序为 -1、样本不足为 null', () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBe(1);
    expect(spearman([1, 2, 3, 4], [40, 30, 20, 10])).toBe(-1);
    expect(spearman([1, 2], [1, 2])).toBeNull();
    // 一侧无变化 → 秩方差为 0，不给假相关。
    expect(spearman([1, 2, 3], [5, 5, 5])).toBeNull();
  });

  it('章节不足最低线一律 observe（不给 pass）', () => {
    const result = correlateStyleScores([
      row(1, 30, { modificationRate: 0.1, blindRating: 4 }),
      row(2, 60, { modificationRate: 0.3, blindRating: 3 }),
      row(3, 90, { modificationRate: 0.5, blindRating: 2 }),
    ]);
    expect(result.conclusion).toBe('observe');
    expect(result.pairs[0]?.conclusion).toBe('observe');
    expect(result.pairs[0]?.reason).toContain('只观察');
  });

  it('够样本时分数与修改率同序 → 该对照 pass', () => {
    const rows = Array.from({ length: 100 }, (_, index) =>
      row(index + 1, 20 + index * 0.7, { modificationRate: 0.05 + index * 0.009 }),
    );
    const result = correlateStyleScores(rows);
    expect(result.conclusion).toBe('pass');
    const pair = result.pairs.find((item) => item.metric === 'modificationRate');
    expect(pair?.rho).toBe(1);
    expect(pair?.conclusion).toBe('pass');
  });

  it('高分版本盲评反而更低 → 命中代理指标，必须停', () => {
    const rows = [
      ...Array.from({ length: 50 }, (_, index) => row(index + 1, 70 + index * 0.2, {
        blindRating: 2,
        promptVersion: 'prompt-high-score',
      })),
      ...Array.from({ length: 50 }, (_, index) => row(index + 51, 30 + index * 0.2, {
        blindRating: 4,
        promptVersion: 'prompt-low-score',
      })),
    ];
    const result = correlateStyleScores(rows);
    expect(result.proxyRisk).toBe(true);
    expect(result.proxyNote).toContain('停止用分数驱动 prompt 优化');
    expect(result.byPrompt).toHaveLength(2);
  });

  it('分数与盲评同向时不报代理风险', () => {
    const rows = [
      ...Array.from({ length: 50 }, (_, index) => row(index + 1, 70 + index * 0.2, {
        blindRating: 4.5,
        promptVersion: 'prompt-good',
      })),
      ...Array.from({ length: 50 }, (_, index) => row(index + 51, 30 + index * 0.2, {
        blindRating: 2.5,
        promptVersion: 'prompt-bad',
      })),
    ];
    expect(correlateStyleScores(rows).proxyRisk).toBe(false);
  });

  it('关联报告带口径声明（修改率 = segment-lcs-v1，盲评 = 真人 1–5）', () => {
    const markdown = renderStyleCorrelationReport(
      correlateStyleScores([row(1, 60, { modificationRate: 0.2, promptVersion: 'p1' })]),
      { generatedAt: '2026-10-22T00:00:00.000Z', corpusHash: 'sha256:corr' },
    );
    expect(markdown).toContain('关联分析');
    expect(markdown).toContain('segment-lcs-v1');
    expect(markdown).toContain('不作验收门槛');
    expect(markdown).toContain('prompt 版本对照');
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
