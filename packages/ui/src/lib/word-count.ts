/**
 * 字数展示（万字口径）。
 *
 * 此前有两份各写各的：作品库无论大小都除一万（500 字显示成「0.1 万」），
 * 统计页只在 ≥1 万时才折万。同一个概念两个口径，作者在同一屏里会看到两种写法。
 * 这里统一成「不到一万就老实报数字」，因为短篇/单章的字数本来就该看得见原值。
 */
'use strict';

/** 字数 → 展示串：<10000 用原值（千分位），≥10000 折成「x.x 万」。 */
export function formatWords(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  if (safe >= 10_000) return `${(safe / 10_000).toFixed(1)} 万`;
  return safe.toLocaleString('zh-CN');
}

/** 进度百分比：目标缺失或 ≤0 时返回 null，由界面显示「未设目标」而不是 0% 或 Infinity。 */
export function progressPercent(wordCount: number, targetLength: number | null): number | null {
  if (targetLength === null || targetLength <= 0) return null;
  const raw = (wordCount / targetLength) * 100;
  if (!Number.isFinite(raw)) return null;
  return Math.min(100, Math.round(raw));
}
