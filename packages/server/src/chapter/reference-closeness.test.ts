/**
 * 「像不像」贴合度纯函数（P0-3）约束测试。
 *
 * 不启真库、不调模型：用两种句长截然不同的合成中文正文，钉住
 * 「同书高 / 异书低」这个核心判据，以及各类"不该硬凑分数"的降级分支。
 */
import { describe, expect, it } from 'vitest';

import {
  CLOSENESS_DIMENSIONS,
  CLOSENESS_MIN_SAMPLES,
  computeReferenceCloseness,
  type ClosenessInput,
} from './reference-closeness';

/** 纯 CJK 基底，重复截取以精确控制每句字数（句长是贴合度主维度）。 */
const BASE = '他推开那扇旧木门看见院子里落满枯叶风从屋檐上滑下来';

function prose(sentenceLen: number, sentenceCount: number): string {
  const lines: string[] = [];
  for (let i = 0; i < sentenceCount; i += 1) {
    const n = Math.max(3, sentenceLen + (i % 3) - 1);
    let s = '';
    while (s.length < n) s += BASE;
    lines.push(`${s.slice(0, n)}。`);
  }
  return lines.join('');
}

/** 同一本书的 4 段位置样本：句长围绕 10 字小幅波动，形成真实带宽。 */
const SHORT_SAMPLES = [prose(10, 15), prose(11, 15), prose(9, 15), prose(10, 16)];

function input(overrides: Partial<ClosenessInput> = {}): ClosenessInput {
  return {
    chapterText: prose(10, 40),
    referenceSamples: SHORT_SAMPLES,
    targetRefId: 'ref-anchor',
    targetRefTitle: '夜航船',
    ...overrides,
  };
}

describe('可下结论时：同书高 / 异书低', () => {
  it('与参考书同一声线 → close，分数高，六维都在', () => {
    const report = computeReferenceCloseness(input());
    expect(report.verdict).toBe('close');
    expect(report.score).not.toBeNull();
    expect(report.score ?? 0).toBeGreaterThanOrEqual(70);
    expect(report.dimensions).toHaveLength(CLOSENESS_DIMENSIONS.length);
    expect(report.sampleCount).toBe(SHORT_SAMPLES.length);
    expect(report.note).toContain('夜航船');
    expect(report.note).toContain('不拦截采纳与定稿');
  });

  it('换成句长完全不同的声线 → 分数显著下降，句长维落到带外', () => {
    const same = computeReferenceCloseness(input());
    const different = computeReferenceCloseness(input({ chapterText: prose(38, 12) }));
    expect(different.score ?? 100).toBeLessThan((same.score ?? 0) - 20);
    const sentence = different.dimensions.find((dim) => dim.key === 'avgSentenceLen');
    expect(sentence?.inBand).toBe(false);
    expect(sentence?.closeness).toBeLessThan(0.5);
  });

  it('逐维都给出参考带宽与本章观测值，落在带内要标注', () => {
    const report = computeReferenceCloseness(input());
    for (const dim of report.dimensions) {
      expect(dim.bandLow).toBeLessThanOrEqual(dim.bandHigh);
      expect(dim.closeness).toBeGreaterThanOrEqual(0);
      expect(dim.closeness).toBeLessThanOrEqual(1);
      expect(dim.inBand).toBe(dim.chapter >= dim.bandLow && dim.chapter <= dim.bandHigh);
    }
    expect(report.dimensions.some((dim) => dim.inBand)).toBe(true);
  });

  it('太短的参考块被过滤，sampleCount 反映真实可用段数', () => {
    const report = computeReferenceCloseness(
      input({ referenceSamples: [...SHORT_SAMPLES, '太短。', '也是。'] }),
    );
    expect(report.sampleCount).toBe(SHORT_SAMPLES.length);
  });
});

describe('不该硬凑分数的分支', () => {
  it('无文风锚 → no_anchor、无分数、说明可执行下一步', () => {
    const report = computeReferenceCloseness(input({ targetRefId: null, targetRefTitle: '' }));
    expect(report.verdict).toBe('no_anchor');
    expect(report.score).toBeNull();
    expect(report.dimensions).toEqual([]);
    expect(report.note).toContain('style 角色');
  });

  it(`参考样本少于 ${String(CLOSENESS_MIN_SAMPLES)} 段 → insufficient，note 点名数量`, () => {
    const report = computeReferenceCloseness(input({ referenceSamples: [SHORT_SAMPLES[0] ?? ''] }));
    expect(report.verdict).toBe('insufficient');
    expect(report.score).toBeNull();
    expect(report.note).toContain('参考书可用样本只有 1 段');
  });

  it('本章正文过短 → insufficient，note 点名字数', () => {
    const report = computeReferenceCloseness(input({ chapterText: '就这么一句。' }));
    expect(report.verdict).toBe('insufficient');
    expect(report.score).toBeNull();
    expect(report.note).toContain('本章正文');
  });

  it('两者同时不足 → 两条原因都写出来', () => {
    const report = computeReferenceCloseness(
      input({ chapterText: '短。', referenceSamples: [] }),
    );
    expect(report.note).toContain('参考书可用样本');
    expect(report.note).toContain('本章正文');
  });

  it('无锚优先于样本不足：先告诉作者去指定文风书', () => {
    const report = computeReferenceCloseness(
      input({ targetRefId: null, chapterText: '短。', referenceSamples: [] }),
    );
    expect(report.verdict).toBe('no_anchor');
  });
});
