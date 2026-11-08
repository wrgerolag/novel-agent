/**
 * 免校准诊断的回归钉子：作者反馈「短句偏多、一眼是 AI」，
 * 这组读数要能区分「通篇碎片句」与「长短交替」，且永远不抛错、不改状态。
 */
import { describe, expect, it } from 'vitest';

import { quickStyleSignals, SHORT_SENTENCE_CHARS } from './quick-diagnostics';

const SHORT_ONLY = Array.from({ length: 30 }, (_, i) => `他停了${String(i)}步。`).join('');
const VARIED = [
  '雨从傍晚开始落，先是稀疏的几点打在瓦上，后来连成一片，把整条巷子的灯影揉碎在积水里。',
  '他停了。',
  '门后没有人应声，只有风把半掩的窗推开一寸，又合上，像谁在犹豫要不要把话说完。',
  '她没动。',
  '他想起三年前也是这样的雨夜，那时他还相信一封信能改变什么，如今只剩袖口里被体温焐软的纸角。',
  '走吧。',
  '两个人一前一后踩过积水，谁都没有回头，巷口的灯把影子拉得很长，长到像另一次没有发生的告别。',
]
  .join('')
  .repeat(4);

describe('quickStyleSignals', () => {
  it('通篇短句：短句占比拉满并给出可读提示', () => {
    const signals = quickStyleSignals(SHORT_ONLY);
    expect(signals.sentenceCount).toBeGreaterThan(20);
    expect(signals.shortSentenceRate).toBe(1);
    expect(signals.avgSentenceLen).toBeLessThanOrEqual(SHORT_SENTENCE_CHARS);
    expect(signals.flags.some((flag) => flag.includes('短句密度偏高'))).toBe(true);
  });

  it('长短交替：短句占比明显下降，不误报短句密度', () => {
    const signals = quickStyleSignals(VARIED);
    expect(signals.shortSentenceRate).toBeLessThan(0.6);
    expect(signals.avgSentenceLen).toBeGreaterThan(SHORT_SENTENCE_CHARS);
    expect(signals.flags.some((flag) => flag.includes('短句密度偏高'))).toBe(false);
  });

  it('连续同长句能被识别（最长 run）', () => {
    const signals = quickStyleSignals(SHORT_ONLY);
    expect(signals.maxSameLenRun).toBeGreaterThanOrEqual(6);
  });

  it('空文本与纯标点不抛错，全部归零', () => {
    for (const text of ['', '   \n\n  ', '。。。！！！']) {
      const signals = quickStyleSignals(text);
      expect(signals.sentenceCount).toBe(0);
      expect(signals.shortSentenceRate).toBe(0);
      expect(Number.isFinite(signals.avgSentenceLen)).toBe(true);
    }
  });

  it('纯函数：同一输入两次结果完全一致', () => {
    expect(quickStyleSignals(VARIED)).toEqual(quickStyleSignals(VARIED));
  });
});
