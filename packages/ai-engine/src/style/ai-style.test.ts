/**
 * S3-AI-01 / S3-AI-02：AI 文风风险特征、人类基线分档与 F1 校准单测。
 *
 * 只验证确定性口径和方向性，不声称外部检测器准确性。
 */
import { describe, expect, it } from 'vitest';
import {
  AI_STYLE_BAND_VERSION,
  AI_STYLE_CALIBRATION_VERSION,
  AI_STYLE_FEATURE_VERSION,
  AI_STYLE_F1_FEATURE_IDS,
  AI_STYLE_F1_MIN_GAIN,
  AI_STYLE_VERSION,
  PROVISIONAL_BASELINE_SAMPLE_COUNT,
  WORK_BASELINE_MIN_SAMPLES,
  buildAiStyleBaseline,
  buildAiStyleCalibration,
  buildWorkBaseline,
  computeAiStyleRawFeatures,
  computeAiStyleReport,
} from './ai-style';
import type { AiStyleCalibration, AiStyleSample } from './ai-style';

function variedText(index: number): string {
  const short = `第${String(index)}个短灯亮了。`;
  const long = `老周把信推到桌边，指尖沿着潮湿的木面滑了半寸，又在灯影里停住，像是不愿把话说完。`;
  const middle = `沈砚看着门外那条被雨水洗过的巷子，直到河风把他的袖口吹得鼓起。`;
  return `${short}\n\n${long}\n\n${middle}\n\n“风不对。”掌柜的说。`;
}

function uniformText(): string {
  const sentence = '她看见雨落在青石板的缝隙里';
  return `${sentence}。${sentence}。${sentence}。${sentence}。${sentence}。

她看见雨落在青石板的缝隙里。她知道，从这一刻起，一切都不同了。`;
}

function samples(): readonly AiStyleSample[] {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `human-${String(index + 1)}`,
    label: 'human' as const,
    workId: `work-${String(index + 1)}`,
    text: variedText(index + 1),
  }));
}

function f0Calibration(): AiStyleCalibration {
  return buildAiStyleCalibration(samples(), { corpusHash: 'sha256:test' });
}

/** 两个作品 × 结构逐条变化的人类语料 + 齐整复读的 AI 语料。 */
const OPENERS = ['老周把信推到桌边', '沈砚数着檐下的水', '掌柜的熄了第二盏灯', '河风掀开半页稿纸', '她把玉佩搁在盐罐旁'];
const MIDS = ['指尖沿着潮湿的木面滑了半寸', '门外那条巷子被雨洗得发白', '碗底剩一层冷茶', '有人在隔壁劈柴', '灯芯爆了一下又稳住'];

function humanCorpusText(index: number): string {
  const sentences = 2 + (index % 5);
  const parts: string[] = [];
  for (let s = 0; s < sentences; s += 1) {
    const opener = OPENERS[(index + s) % OPENERS.length];
    const middle = MIDS[(index * 3 + s * 2) % MIDS.length];
    const filler = '巷'.repeat((index + s * 3) % 4) + '雨'.repeat((index + s) % 3);
    parts.push(`${opener}，${middle}，${filler}。`);
  }
  if (index % 3 === 0) parts.push('“风不对？”她问。');
  if (index % 4 === 0) parts.push('盐味、湿木味，还有灯油烧久了的苦味混在一起。');
  const paragraphs = 1 + (index % 3);
  const chunks: string[] = [];
  for (let p = 0; p < paragraphs; p += 1) chunks.push(parts.slice(p * 2, p * 2 + 2).join(''));
  return chunks.filter((chunk) => chunk !== '').join('\n\n');
}

function aiCorpusText(index: number): string {
  const sentence = '她看见雨落在青石板的缝隙里';
  return `${sentence}。${sentence}。${sentence}。${sentence}。${sentence}。

就在这时，她心中五味杂陈。第${String(index)}段，空气仿佛凝固了。她看见雨落在青石板的缝隙里。她知道，从这一刻起，一切都不同了。`;
}

function separableCorpus(perClass: number): readonly AiStyleSample[] {
  const out: AiStyleSample[] = [];
  for (const work of ['work-A', 'work-B']) {
    for (let index = 0; index < perClass; index += 1) {
      out.push({ id: `${work}-human-${String(index)}`, label: 'human', workId: work, text: humanCorpusText(index + 1) });
      out.push({ id: `${work}-ai-${String(index)}`, label: 'ai', workId: work, text: aiCorpusText(index + 1) });
    }
  }
  return out;
}

describe('AI 文风特征 v1', () => {
  it('空文本不抛错，特征值为空', () => {
    const features = computeAiStyleRawFeatures('');
    expect(features.version).toBe(AI_STYLE_FEATURE_VERSION);
    expect(features.charCount).toBe(0);
    expect(features.values.sentence_cv).toBeUndefined();
  });

  it('连续同长句会拉高 same_len_run，句长熵下降', () => {
    const varied = computeAiStyleRawFeatures(variedText(1));
    const uniform = computeAiStyleRawFeatures(uniformText());
    expect(uniform.values.same_len_run ?? 0).toBeGreaterThan(varied.values.same_len_run ?? 0);
    expect(uniform.values.sentence_entropy ?? 1).toBeLessThan(varied.values.sentence_entropy ?? 1);
  });

  it('词典密度能捕捉过渡词与抽象情绪', () => {
    const report = computeAiStyleRawFeatures('就在这时，忽然，她心中五味杂陈。', {
      negativePhrases: ['五味杂陈'],
    });
    expect(report.values.transition_density ?? 0).toBeGreaterThan(0);
    expect(report.values.abstract_emotion_density ?? 0).toBeGreaterThan(0);
    expect(report.values.negative_density ?? 0).toBeGreaterThan(0);
  });
});

describe('人类基线分档 v1', () => {
  it('无人类样本时明确拒绝校准', () => {
    expect(() => buildAiStyleBaseline([], { corpusHash: 'sha256:empty' })).toThrow(/人类基线样本数为 0/u);
  });

  it('均匀文本相对人类基线得到更高风险分', () => {
    const calibration = f0Calibration();
    const low = computeAiStyleReport(variedText(99), calibration);
    const high = computeAiStyleReport(uniformText(), calibration);
    expect(high.score).toBeGreaterThan(low.score);
    expect(low.version).toBe(AI_STYLE_VERSION);
    expect(low.confidence).toBe('low');
    expect(low.warnings).toContain('baseline_small');
    expect(low.calibration.method).toBe(AI_STYLE_BAND_VERSION);
    expect(low.calibration.version).toBe(AI_STYLE_CALIBRATION_VERSION);
  });

  it('少于 350 字只给低置信度，并给出可执行证据', () => {
    const calibration = f0Calibration();
    const report = computeAiStyleReport(uniformText(), calibration);
    expect(report.confidence).toBe('low');
    expect(report.warnings).toContain('text_short');
    expect(report.evidence.length).toBeGreaterThan(0);
    expect(report.evidence[0]?.suggestion).toMatch(/短句|段尾|过渡词|抽象|重复/u);
  });

  it('短文本不单独给出 high 结论：分数仍在 high 区，档位封顶为 watch', () => {
    const calibration = f0Calibration();
    const report = computeAiStyleReport(uniformText(), calibration);
    // 封顶必须真的发生：先证明未封顶的分数确实落在 high 区，否则这条断言是恒真的。
    expect(report.score).toBeGreaterThanOrEqual(80);
    expect(report.band).toBe('watch');
    expect(report.confidence).toBe('low');
  });

  it('报告字段封闭：不出现 AI 概率/署名判定', () => {
    const serialized = JSON.stringify(computeAiStyleReport(uniformText(), f0Calibration()));
    for (const forbidden of ['aiProbability', 'aiRate', 'authorship']) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe('F1 校准 v1（S3-AI-02）', () => {
  it('单作品语料不做按作品交叉验证，保留 F0 并写明原因', () => {
    const single = samples().map((sample) => ({ ...sample, workId: 'work-only' }));
    const calibration = buildAiStyleCalibration(single, { corpusHash: 'sha256:single' });
    expect(calibration.model).toBeNull();
    expect(calibration.activeMethod).toBe(AI_STYLE_BAND_VERSION);
    expect(calibration.cv.enabled).toBe(false);
    expect(calibration.cv.note).toContain('交叉验证');
  });

  it('标注不足时不训练模型，只登记原因', () => {
    const calibration = buildAiStyleCalibration(samples(), { corpusHash: 'sha256:small', minPerClass: 30 });
    expect(calibration.model).toBeNull();
    expect(calibration.cv.note).toMatch(/标注不足|交叉验证/u);
  });

  it('校准包版本化：F0 基线 + 语料哈希 + 按作品交叉验证明细齐备', () => {
    const calibration = buildAiStyleCalibration(separableCorpus(30), { corpusHash: 'sha256:sep', iterations: 300 });
    expect(calibration.version).toBe(AI_STYLE_CALIBRATION_VERSION);
    expect(calibration.corpusHash).toBe('sha256:sep');
    expect(calibration.cv.works).toBe(2);
    expect(calibration.cv.humanN).toBe(60);
    expect(calibration.cv.aiN).toBe(60);
    expect(calibration.cv.perWork.map((fold) => fold.workId).sort()).toEqual(['work-A', 'work-B']);
    expect(calibration.cv.minGain).toBe(AI_STYLE_F1_MIN_GAIN);
    expect(calibration.band.scoreThresholds.p95).toBeGreaterThan(0);
  });

  it('AUC 增量 < 0.03 时按文档口径保留 F0，不写模型', () => {
    const calibration = buildAiStyleCalibration(separableCorpus(30), { corpusHash: 'sha256:gain', iterations: 300 });
    expect(calibration.cv.deltaAuc).not.toBeNull();
    if ((calibration.cv.deltaAuc ?? 0) >= AI_STYLE_F1_MIN_GAIN) {
      expect(calibration.activeMethod).toBe('f1-logistic-v1');
      return;
    }
    expect(calibration.model).toBeNull();
    expect(calibration.activeMethod).toBe(AI_STYLE_BAND_VERSION);
    expect(calibration.cv.note).toContain('保留 F0');
  });

  it('启用 F1：权重非负、分档仍锚定人类基线、AI 文本风险高于人类文本', () => {
    const corpus = separableCorpus(30);
    const calibration = buildAiStyleCalibration(corpus, {
      corpusHash: 'sha256:f1',
      iterations: 400,
      minGain: 0,
    });
    expect(calibration.activeMethod).toBe('f1-logistic-v1');
    const model = calibration.model;
    if (model === null) throw new Error('minGain=0 时应产出 F1 模型');
    expect(model.weights).toHaveLength(AI_STYLE_F1_FEATURE_IDS.length);
    expect(model.weights.every((weight) => weight >= 0)).toBe(true);
    expect(model.thresholds.max).toBeGreaterThan(model.thresholds.p95);

    // 分档断言必须用够长的样本：不足 350 字按 PRD FR-23 封顶为 watch（见上一条用例），
    // 拿短样本验 high 档会把「证据不足」和「风险低」混为一谈。
    const aiText = Array.from({ length: 5 }, (_, k) => aiCorpusText(7 + k)).join('\n\n');
    const ai = computeAiStyleReport(aiText, calibration);
    expect(ai.calibration.method).toBe('f1-logistic-v1');
    expect(ai.score).toBeGreaterThanOrEqual(80);
    // 语料只有 60 段人类样本 → 基线是临时的，档位只降不升（D1 冷启动降级）
    expect(calibration.band.sampleCount).toBeLessThan(PROVISIONAL_BASELINE_SAMPLE_COUNT);
    expect(ai.band).toBe('watch');
    expect(ai.warnings).toContain('baseline_provisional');

    // 基线攒够之后同一条文本必须能升档：只降不升的那条规则不能顺便把高分也压平
    const settled = {
      ...calibration,
      band: { ...calibration.band, sampleCount: PROVISIONAL_BASELINE_SAMPLE_COUNT + 20 },
    };
    const settledAi = computeAiStyleReport(aiText, settled);
    expect(settledAi.band === 'high' || settledAi.band === 'very_high').toBe(true);
    expect(settledAi.warnings).not.toContain('baseline_provisional');

    // 人类样本必须整体落在校准边界以下（45 = 人类 P95），且分数有真实展布而非退化常数。
    const humanScores = corpus
      .filter((sample) => sample.label === 'human')
      .slice(0, 12)
      .map((sample) => computeAiStyleReport(sample.text, calibration).score);
    expect(Math.max(...humanScores)).toBeLessThan(45);
    expect(new Set(humanScores).size).toBeGreaterThan(3);
  });

  it('F1 分数不越界，且不输出 AI 概率字段', () => {
    const calibration = buildAiStyleCalibration(separableCorpus(20), { corpusHash: 'sha256:bound', iterations: 200, minGain: 0 });
    for (const text of [humanCorpusText(3), aiCorpusText(9), uniformText(), variedText(2)]) {
      const report = computeAiStyleReport(text, calibration);
      expect(report.score).toBeGreaterThanOrEqual(0);
      expect(report.score).toBeLessThanOrEqual(100);
    }
    expect(JSON.stringify(computeAiStyleReport(aiCorpusText(9), calibration))).not.toMatch(/aiProbability|aiRate|authorship/u);
  });
});

describe('D8 度量分轨：叙述与对话分开量句长', () => {
  it('两轨各自都很齐整时，混算的句长 CV 反而显得「很多变」', () => {
    // 叙述三句 8–9 字、对话四句 4 字：每一轨都齐整，混在一起却被双峰拉开
    const narrative = '他把灯芯剪短了一截。屋里暗下来一截半。影子跟着矮了半寸。';
    const dialogue = '“你来了吗。”“我来了啊。”“那就坐吧。”“我这就坐。”';
    const split = computeAiStyleRawFeatures(`${narrative}${dialogue}`);

    expect(split.values.narrative_sentence_cv).toBeLessThan(0.15);
    expect(split.values.dialogue_sentence_cv).toBeLessThan(0.05);
    // 混算值高不是「有变化」，而是「两轨长短不同」——用它做节奏判据必然漏报
    expect(split.values.sentence_cv).toBeGreaterThan(0.25);
  });

  it('没有对话时对话轨特征缺省（不给 0 分风险，交给 F1 按 0.5 中性填）', () => {
    const onlyNarrative = '他把灯芯剪短了一截，屋里暗下来。窗外有人推车经过，木轮压过碎石。';
    const features = computeAiStyleRawFeatures(onlyNarrative);
    expect(features.values.dialogue_sentence_cv).toBeUndefined();
  });
});

describe('D2 每作品基线', () => {
  const workSamples = Array.from({ length: 24 }, (_, index) => ({
    id: `w-${String(index)}`,
    label: 'human' as const,
    workId: 'work-self',
    text: variedText(index + 1).repeat(3),
  }));

  it('章数不足时明确拒绝，不产出半成品基线', () => {
    expect(() =>
      buildWorkBaseline({ workId: 'work-self', samples: workSamples.slice(0, WORK_BASELINE_MIN_SAMPLES - 1) }),
    ).toThrow(new RegExp(`至少需要 ${String(WORK_BASELINE_MIN_SAMPLES)} 章`, 'u'));
  });

  it('够章数即产出作品分位，并记录样本数与来源', () => {
    const baseline = buildWorkBaseline({
      workId: 'work-self',
      samples: workSamples,
      sources: { human: 20, import: 4 },
      builtAt: '2026-11-09T00:00:00.000Z',
    });
    expect(baseline.workId).toBe('work-self');
    expect(baseline.sampleCount).toBe(workSamples.length);
    expect(baseline.builtAt).toBe('2026-11-09T00:00:00.000Z');
    expect(Object.keys(baseline.featureQuantiles).length).toBeGreaterThan(5);
    expect(baseline.sources).toEqual({ human: 20, import: 4 });
  });

  it('传了作品基线后 voiceDrift 走作品分位，modelDrift 仍走全局分位', () => {
    const calibration = buildAiStyleCalibration(separableCorpus(30), {
      corpusHash: 'sha256:work',
      iterations: 200,
      minGain: 0,
    });
    const baseline = buildWorkBaseline({
      workId: 'work-A',
      samples: workSamples.map((sample) => ({ ...sample, text: aiCorpusText(5) })),
    });
    const text = aiCorpusText(9);
    const plain = computeAiStyleReport(text, calibration);
    const scoped = computeAiStyleReport(text, calibration, { workBaseline: baseline });

    // 换成「自己写过的东西都长这样」的基线后，同样文本的声音偏离必然不同
    expect(scoped.profile.voiceDrift).not.toBe(plain.profile.voiceDrift);
    // 「像不像模型」那把尺子不跟着换
    expect(scoped.profile.modelDrift).toBe(plain.profile.modelDrift);
    expect(scoped.workBaseline).toMatchObject({ sampleCount: workSamples.length });
  });
});
