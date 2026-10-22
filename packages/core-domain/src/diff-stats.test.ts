/**
 * 修改率统计单测（S2-UI-01 / FR-09）：算法固定，数值必须可解释。
 */
import { describe, expect, it } from 'vitest';
import { computeDiffStats, originForRatio, splitSegments } from './diff-stats';

describe('修改率 diff 统计', () => {
  it('句段切分：按句末标点与换行', () => {
    expect(splitSegments('第一句。第二句！第三句？\n第四句')).toEqual([
      '第一句。',
      '第二句！',
      '第三句？',
      '第四句',
    ]);
  });

  it('未改动：ratio=0，全部记 AI 血统', () => {
    const stats = computeDiffStats('第一句。第二句。', '第一句。第二句。');
    expect(stats.aiCharCount).toBe(8);
    expect(stats.humanEditChars).toBe(0);
    expect(stats.humanEditRatio).toBe(0);
    expect(originForRatio(stats.humanEditRatio, 'human')).toBe('ai');
  });

  it('部分改写：只把未匹配句段记人工', () => {
    const stats = computeDiffStats('第一句。第二句。第三句。', '第一句。改写的第二句。第三句。');
    expect(stats.aiCharCount).toBe(8); // 第一句(4) + 第三句(4)
    expect(stats.humanEditChars).toBe(7); // 改写的第二句。
    expect(stats.humanEditRatio).toBeCloseTo(0.4667, 4);
    expect(originForRatio(stats.humanEditRatio, 'human')).toBe('mixed');
    expect(stats.insertedChars).toBe(7);
    expect(stats.deletedChars).toBe(4);
    expect(stats.algorithm).toBe('segment-lcs-v1');
  });

  it('全新内容：ratio=1，记 human', () => {
    const stats = computeDiffStats('旧句子。', '完全不同的新内容。');
    expect(stats.aiCharCount).toBe(0);
    expect(stats.humanEditRatio).toBe(1);
    expect(originForRatio(stats.humanEditRatio, 'human')).toBe('human');
  });

  it('无父版本：视为全人工；import 不被改写来源', () => {
    const stats = computeDiffStats(null, '导入的第一句。');
    expect(stats.humanEditRatio).toBe(1);
    expect(stats.insertedChars).toBe(7);
    expect(originForRatio(stats.humanEditRatio, 'import')).toBe('import');
  });

  it('空新版本：全 0，不产生除零', () => {
    const stats = computeDiffStats('旧句子。', '');
    expect(stats.humanEditRatio).toBe(0);
    expect(stats.aiCharCount).toBe(0);
  });
});
