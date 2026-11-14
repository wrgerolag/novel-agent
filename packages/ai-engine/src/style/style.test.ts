/**
 * 文风指标与黄金值对拍（S1-AI-07）：
 * - `fixtures/style/golden-01.txt` + `expected.json` 由 QA-04 ⑥ 独立脚本产出；
 * - 句长 CV / 对话占比 / 4-gram 重复率 / 清单命中数必须 4 位小数一致。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeStyleMetrics,
  countCjk,
  evaluateStyleGates,
  round4,
  splitSentences,
  StyleChecker,
} from './metrics';

interface ExpectedFixture {
  readonly file: string;
  readonly negativePhrases: readonly string[];
  readonly metrics: {
    readonly charCount: number;
    readonly sentenceCount: number;
    readonly avgSentenceLen: number;
    readonly sentenceCv: number;
    readonly dialogueRatio: number;
    readonly gram4Repeat: number;
    readonly negativeHits: number;
  };
}

function loadGolden(): { text: string; expected: ExpectedFixture } {
  const dir = join(__dirname, '../../../../fixtures/style');
  const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as ExpectedFixture;
  const text = readFileSync(join(dir, expected.file), 'utf8');
  return { text, expected };
}

describe('黄金值对拍（4 位小数）', () => {
  it('全部指标与 QA-04 独立脚本一致', () => {
    const { text, expected } = loadGolden();
    const report = new StyleChecker().report(text, {
      negativePhrases: expected.negativePhrases,
    });

    expect(report.metrics.charCount).toBe(expected.metrics.charCount);
    expect(report.metrics.sentenceCount).toBe(expected.metrics.sentenceCount);
    expect(round4(report.metrics.avgSentenceLen)).toBe(expected.metrics.avgSentenceLen);
    expect(round4(report.metrics.sentenceCv)).toBe(expected.metrics.sentenceCv);
    expect(round4(report.metrics.dialogueRatio)).toBe(expected.metrics.dialogueRatio);
    expect(round4(report.metrics.gram4Repeat)).toBe(expected.metrics.gram4Repeat);
    expect(report.metrics.negativeHits).toBe(expected.metrics.negativeHits);
    expect([...report.negativeHitPhrases].sort()).toEqual([...expected.negativePhrases].sort());
  });

  it('黄金样本至少 800 字，且命中 2 处负面清单', () => {
    const { text, expected } = loadGolden();
    expect(countCjk(text)).toBeGreaterThanOrEqual(800);
    expect(expected.metrics.negativeHits).toBe(2);
  });
});

describe('指标口径单测', () => {
  it('切句：按中文/英文句末与换行，忽略纯标点片段，句长不含标点', () => {
    expect(splitSentences('雨停了。他回头！\n“你来了？”')).toEqual([
      '雨停了。',
      '他回头！',
      '“你来了？”',
    ]);
    expect(splitSentences('。。。\n')).toEqual([]);
  });

  it('对话占比：只统计中文引号内 CJK / 全文 CJK', () => {
    const report = computeStyleMetrics('他停下了。“走吧。”她说。');
    // 全文 8 个 CJK；引号内 2 个 → 0.25
    expect(round4(report.metrics.dialogueRatio)).toBe(0.25);
  });

  it('4-gram 重复率：同一 4 字重复时 >0，全部唯一时为 0', () => {
    const unique = computeStyleMetrics('春江潮水连海平海上明月共潮生');
    expect(unique.metrics.gram4Repeat).toBe(0);
    const repeated = computeStyleMetrics('春江春江春江春江');
    expect(repeated.metrics.gram4Repeat).toBeGreaterThan(0);
  });

  it('空文本全 0，不抛错', () => {
    const report = computeStyleMetrics('');
    expect(report.metrics).toMatchObject({
      charCount: 0,
      sentenceCount: 0,
      avgSentenceLen: 0,
      sentenceCv: 0,
      dialogueRatio: 0,
      gram4Repeat: 0,
      negativeHits: 0,
    });
  });

  it('负面清单按非重叠子串计数', () => {
    const report = computeStyleMetrics('空气仿佛凝固，空气仿佛凝固。', {
      negativePhrases: ['空气仿佛凝固'],
    });
    expect(report.metrics.negativeHits).toBe(2);
    expect(report.hits[0]?.spans).toHaveLength(2);
  });
});

describe('检测加固（2026-11-08）：分布特征 / 元叙述 / 密度级 / 门禁', () => {
  it('新统计字段：短句占比、长句占比、句长标准差、破折号占比', () => {
    // 9 句：5 短（≤5 字）+ 4 长（≥25 字）；标准差必然偏大
    const text = [
      '他跑了。',
      '她笑了。',
      '雨很大。',
      '门开了。',
      '灯亮了。',
      '他沿着河边的小路一直往前走，走了很久也没有看到那座桥的影子。',
      '屋子里静得可怕，连墙上挂钟的走针声都听得一清二楚，谁也没有先开口说话。',
      '山路上的风卷着碎石扑过来，她把斗篷裹紧了些，低头继续朝垭口的方向走。',
      '那封信在他口袋里搁了整整三天，纸角都被磨软了，他始终没有想好要怎么开口。',
    ].join('\n');
    const m = computeStyleMetrics(text).metrics;
    expect(m.sentenceCount).toBe(9);
    expect(m.shortSentenceRate).toBeCloseTo(5 / 9, 4);
    expect(m.longSentenceRate).toBeCloseTo(4 / 9, 4);
    expect(m.sentenceStdDev).toBeGreaterThan(5);
    // 破折号占标点比：3 个 —— ÷ 全部标点
    const dash = computeStyleMetrics('他来了——带着伞。她没走——也没说话——只是看着。').metrics;
    expect(dash.dashRatio).toBeGreaterThan(0);
  });

  it('元叙述命中：正文出现作者工作台口吻即计数', () => {
    const report = computeStyleMetrics(
      '他想不明白。上一章明明还说好了一起去，这几章怎么就变了。她不知道，读者会发现问题所在。',
      { metaPatterns: [] },
    );
    // metaPatterns 传 [] 可关闭默认词表——这里只为验证开关；真正计数用默认词表
    expect(report.metrics.metaNarrativeHits).toBe(0);
    const hits = computeStyleMetrics('他想不明白。上一章明明还说好了一起去。').metrics;
    expect(hits.metaNarrativeHits).toBeGreaterThanOrEqual(1);
  });

  it('「不是A，而是B」否定铺垫计数', () => {
    const report = computeStyleMetrics('他要的不是原谅，而是时间。这不是愤怒，而是疲惫。');
    expect(report.metrics.notButCount).toBe(2);
  });

  it('密度级短语：perKilo 与明细返回', () => {
    // 40 个 CJK，"缓缓"×2 → 每千字 50 次
    const report = computeStyleMetrics('他缓缓地走，缓缓地说，其余的句子都在填补剩下的长度到四十个字为止。', {
      densityPhrases: [{ phrase: '缓缓', perKiloCap: 2 }],
    });
    expect(report.metrics.densityHits).toBe(2);
    const detail = report.density[0];
    expect(detail?.phrase).toBe('缓缓');
    expect(detail?.perKilo).toBeGreaterThan(2);
  });

  it('门禁：短文跳过（误报防护），长文按零容忍密度/密度超限/元叙述/电报体判级', () => {
    const short = evaluateStyleGates(computeStyleMetrics('空气仿佛凝固。', {
      negativePhrases: ['空气仿佛凝固'],
    }));
    expect(short.skipped).toBe(true);
    expect(short.level).toBe('clear');

    // 参差句长的干净基底（长短交替，避免触发电报体反向指纹）
    const base =
      '他往窗外看了一会儿，楼下的路灯亮着，风把树叶吹得响。他坐下。' +
      '茶凉了，他也没喝一口，只是把那张纸条翻来覆去地看了好几遍，像是要从字缝里看出点别的什么来。';

    // 造一篇 800+ 字、零容忍套话密集的文本 → high（>3 次/千字）
    const heavyText = base.repeat(12) + '空气仿佛凝固。空气仿佛凝固。空气仿佛凝固。';
    const heavyReport = computeStyleMetrics(heavyText, { negativePhrases: ['空气仿佛凝固'] });
    const heavy = evaluateStyleGates(heavyReport);
    expect(heavyReport.metrics.charCount).toBeGreaterThan(800);
    expect(heavy.level).toBe('high');
    expect(heavy.reasons.some((r) => r.startsWith('zero_phrases_per_kilo'))).toBe(true);

    // 孤立一处零容忍 → warn 而不是 high（误报防护：孤立命中≠事故）
    const mildText = base.repeat(12) + '空气仿佛凝固。';
    const mild = evaluateStyleGates(computeStyleMetrics(mildText, { negativePhrases: ['空气仿佛凝固'] }));
    expect(mild.level).toBe('warn');
    expect(mild.reasons).toContain('zero_phrases=1');

    // 干净文本 → clear
    const clean = evaluateStyleGates(computeStyleMetrics(base.repeat(12)));
    expect(clean.level).toBe('clear');
  });

  it('电报体反向指纹：短句占比过高 → warn（防「去AI删过头」）；小样本走低门槛参数', () => {
    // 30 个 ≤5 字短句，标准差极小；总字数不足 800，用低 minChars 验证判级逻辑本身
    const telegraphText = Array.from({ length: 30 }, (_, i) => `他走了${String(i % 10)}步。`).join('');
    const report = computeStyleMetrics(telegraphText);
    const gates = evaluateStyleGates(report, { minChars: 100 });
    expect(gates.skipped).toBe(false);
    expect(gates.reasons.some((reason) => reason.startsWith('telegraph_short'))).toBe(true);
  });
});
