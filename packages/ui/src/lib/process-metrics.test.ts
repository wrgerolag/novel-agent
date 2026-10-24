// @vitest-environment node
/**
 * 过程仪表派生计算（批次 4）：完稿预测的「数据不足」门槛与卡文强度。
 * 这些是纯函数，单测直接钉住口径，避免 UI 上伪装出精确日期。
 */
import { describe, expect, it } from 'vitest';

import type { ProcessMetricsView } from '../api/client';
import { daysBetween, etaOf, heatOf, rangeToDays } from './process-metrics';

function metrics(overrides: Partial<ProcessMetricsView> = {}): ProcessMetricsView {
  return {
    daily: [],
    hours: [],
    chapters: [],
    editRatio: [],
    targetLength: 100_000,
    writtenWords: 60_000,
    ...overrides,
  };
}

function chapter(overrides: Partial<ProcessMetricsView['chapters'][number]> = {}): ProcessMetricsView['chapters'][number] {
  return {
    chapterNo: 1,
    title: '第 1 章',
    wordCount: 3000,
    status: 'adopted',
    generations: 1,
    versions: 1,
    firstAt: '2026-10-20T10:00:00.000Z',
    lastAt: '2026-10-20T12:00:00.000Z',
    ...overrides,
  };
}

describe('rangeToDays', () => {
  it('三个选项映射到 7/30/365，未知值按全部处理', () => {
    expect(rangeToDays('7d')).toBe(7);
    expect(rangeToDays('30d')).toBe(30);
    expect(rangeToDays('all')).toBe(365);
  });
});

describe('heatOf / daysBetween', () => {
  it('无版本章节不发热，天数按 lastAt 算', () => {
    expect(daysBetween(null, null)).toBe(0);
    expect(heatOf(chapter({ generations: 0, versions: 0, firstAt: null, lastAt: null }))).toBe(0);
    expect(daysBetween('2026-10-01T00:00:00.000Z', '2026-10-08T00:00:00.000Z')).toBe(7);
  });

  it('生成 3 次 / 版本 5 个 / 拖 7 天 各自到顶，封顶 1', () => {
    expect(heatOf(chapter({ generations: 3 }))).toBe(1);
    expect(heatOf(chapter({ versions: 5 }))).toBe(1);
    expect(heatOf(chapter({ firstAt: '2026-10-01T00:00:00.000Z', lastAt: '2026-10-08T00:00:00.000Z' }))).toBe(1);
    expect(heatOf(chapter({ generations: 9, versions: 20 }))).toBe(1);
  });
});

describe('etaOf：不完备时明说「数据不足」', () => {
  it('未设目标字数 → 未设目标', () => {
    const result = etaOf(metrics({ targetLength: null }));
    expect(result.text).toBe('未设目标');
    expect(result.reliable).toBe(false);
  });

  it('已达标 → 不再预测日期', () => {
    const result = etaOf(metrics({ targetLength: 50_000, writtenWords: 60_000 }));
    expect(result.text).toBe('已达标');
    expect(result.reliable).toBe(true);
  });

  it('写作日样本 <3 → 数据不足（不硬算）', () => {
    const result = etaOf(metrics({
      daily: [{ date: '2026-10-23', words: 3000 }, { date: '2026-10-24', words: 0 }],
    }));
    expect(result.text).toBe('数据不足');
    expect(result.hint).toContain('只有 1 天有产出');
  });

  it('日产出波动 >50% → 数据不足', () => {
    const result = etaOf(metrics({
      daily: [
        { date: '2026-10-21', words: 1000 },
        { date: '2026-10-22', words: 5000 },
        { date: '2026-10-23', words: 500 },
      ],
    }));
    expect(result.text).toBe('数据不足');
    expect(result.hint).toContain('波动');
  });

  it('样本够且稳定 → 给日期区间，并标注日均与剩余字数', () => {
    const result = etaOf(metrics({
      targetLength: 100_000,
      writtenWords: 60_000,
      daily: [
        { date: '2026-10-21', words: 2000 },
        { date: '2026-10-22', words: 2200 },
        { date: '2026-10-23', words: 2100 },
        { date: '2026-10-24', words: 2300 },
      ],
    }));
    expect(result.reliable).toBe(true);
    expect(result.text).toMatch(/月/u);
    expect(result.hint).toContain('还差 40000 字');
    expect(result.hint).toContain('日均 2150 字');
  });
});
