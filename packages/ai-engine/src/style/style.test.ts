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
