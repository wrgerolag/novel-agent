/**
 * 成本的唯一显示口径：账本用整数微元（`cost_micro`），界面固定四位小数。
 *
 * 之前 `yuan()` 在工作台与统计页各有一份逐字相同的实现，上下文页再加第三份时
 * 就出现了「同一笔费用两个地方显示不一样」的可能。
 */
'use strict';

export function yuan(micro: string | undefined): string {
  if (micro === undefined) return '¥ 0.0000';
  return `¥ ${(Number(micro) / 1_000_000).toFixed(4)}`;
}
