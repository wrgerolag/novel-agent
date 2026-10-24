/**
 * 过程仪表（批次 4）的派生计算：卡文强度、完稿预测、时间范围映射。
 *
 * 放在 lib 里而不是页面内，是为了让「数据不足」这类判定能被单测直接钉住——
 * 预测错一天不致命，但把「样本不足」硬算成一个日期会误导排期。
 */
'use strict';

import type { ProcessMetricsView } from '../api/client';

/** 时间范围 → 回溯天数（与统计页下拉同一套选项）。 */
export function rangeToDays(option: 'all' | '7d' | '30d'): number {
  if (option === '7d') return 7;
  if (option === '30d') return 30;
  return 365;
}

export function daysBetween(from: string | null, to: string | null): number {
  if (from === null) return 0;
  const start = new Date(from).getTime();
  const end = to === null ? Date.now() : new Date(to).getTime();
  return Math.max(0, Math.round((end - start) / 86_400_000));
}

/** 卡文强度：生成次数 / 版本数 / 跨度天数，任一超标就加深（0–1）。 */
export function heatOf(chapter: ProcessMetricsView['chapters'][number]): number {
  const span = daysBetween(chapter.firstAt, chapter.lastAt);
  const score = Math.max(chapter.generations / 3, chapter.versions / 5, span / 7);
  return Math.max(0, Math.min(1, score));
}

export interface EtaResult {
  readonly text: string;
  readonly hint: string;
  readonly reliable: boolean;
}

/**
 * 完稿预测：沿用 `etaReliable` 口径——写作日样本 <3 或最大偏差/均值 >50% 就明说「数据不足」。
 * 预测区间用 ±20% 余量，不假装能精确到某一天。
 */
export function etaOf(process: ProcessMetricsView): EtaResult {
  if (process.targetLength === null || process.targetLength <= 0) {
    return { text: '未设目标', hint: '在作品设置里填目标字数后才能预测完稿日期', reliable: false };
  }
  const remaining = process.targetLength - process.writtenWords;
  if (remaining <= 0) {
    return {
      text: '已达标',
      hint: `已写 ${String(process.writtenWords)} 字 / 目标 ${String(process.targetLength)} 字`,
      reliable: true,
    };
  }
  const active = process.daily.filter((point) => point.words > 0).map((point) => point.words);
  if (active.length < 3) {
    return {
      text: '数据不足',
      hint: `近 ${String(process.daily.length)} 天里只有 ${String(active.length)} 天有产出（至少 3 天再预测）`,
      reliable: false,
    };
  }
  const avg = active.reduce((sum, value) => sum + value, 0) / active.length;
  const deviation = Math.max(...active.map((value) => Math.abs(value - avg))) / avg;
  if (deviation > 0.5) {
    return {
      text: '数据不足',
      hint: `日产出波动 ${(deviation * 100).toFixed(0)}%（超过 50% 不预测，先稳住节奏）`,
      reliable: false,
    };
  }
  const days = Math.ceil(remaining / avg);
  const start = new Date();
  const end = new Date();
  end.setDate(end.getDate() + Math.ceil(days * 1.2));
  const format = (date: Date): string => `${String(date.getMonth() + 1)} 月 ${String(date.getDate())} 日`;
  return {
    text: `${format(start)} – ${format(end)}`,
    hint: `还差 ${String(remaining)} 字 · 日均 ${String(Math.round(avg))} 字（近 ${String(active.length)} 个写作日）`,
    reliable: true,
  };
}
