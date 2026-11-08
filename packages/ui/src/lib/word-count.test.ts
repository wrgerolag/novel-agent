'use strict';

import { describe, expect, it } from 'vitest';
import { formatWords, progressPercent } from './word-count';

describe('① 万字口径', () => {
  it('不到一万报原值，到一万才折万', () => {
    expect(formatWords(500)).toBe('500');
    expect(formatWords(9_999)).toBe('9,999');
    expect(formatWords(10_000)).toBe('1.0 万');
    expect(formatWords(95_459)).toBe('9.5 万');
    expect(formatWords(1_223_846)).toBe('122.4 万');
  });

  it('脏值不炸界面：负数、NaN、Infinity 一律按 0 处理', () => {
    expect(formatWords(-5)).toBe('0');
    expect(formatWords(Number.NaN)).toBe('0');
    expect(formatWords(Number.POSITIVE_INFINITY)).toBe('0');
  });
});

describe('② 进度百分比', () => {
  it('没有目标篇幅时返回 null，让界面显示「未设目标」', () => {
    expect(progressPercent(5000, null)).toBeNull();
    expect(progressPercent(5000, 0)).toBeNull();
    expect(progressPercent(5000, -100)).toBeNull();
  });

  it('整数百分比、封顶 100', () => {
    expect(progressPercent(95_459, 200_000)).toBe(48);
    expect(progressPercent(100_000, 100_000)).toBe(100);
    expect(progressPercent(300_000, 200_000)).toBe(100);
    expect(progressPercent(0, 200_000)).toBe(0);
  });
});
