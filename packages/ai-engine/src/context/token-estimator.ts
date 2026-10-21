/**
 * token 估算（架构 §8.1）：`ceil(chars × k)`，k 初始 1.7。
 *
 * 字符按 Unicode 码点计（CJK 一字一码点），不用 ECMAScript 的 UTF-16 长度，
 * 否则 emoji/生僻字会把 token 估高。`k` 允许按模型实测校准：
 * 每 50 次生成用实际 `tokens_in` 重算，偏差 >10% 才更新，避免单次抖动。
 */
'use strict';

export const DEFAULT_TOKEN_RATIO = 1.7;
export const MIN_TOKEN_RATIO = 0.5;
export const MAX_TOKEN_RATIO = 3;

export function countChars(text: string): number {
  return Array.from(text).length;
}

export function estimateTokens(text: string, k = DEFAULT_TOKEN_RATIO): number {
  if (!Number.isFinite(k) || k <= 0) throw new Error(`token 系数非法：${String(k)}`);
  return Math.ceil(countChars(text) * k);
}

/**
 * 用一次真实调用校准系数。
 * - `actualTokens <= 0` / `chars <= 0` → 保留旧值（没有有效样本）；
 * - 偏差 ≤10% → 保留旧值（避免小样本抖动）；
 * - 结果夹在 [0.5, 3]，防止上游把 usage 漏报成 0 或异常大数。
 */
export function calibrateTokenRatio(
  actualTokens: number,
  chars: number,
  previous = DEFAULT_TOKEN_RATIO,
): number {
  if (!Number.isFinite(previous) || previous <= 0) {
    throw new Error(`token 系数非法：${String(previous)}`);
  }
  if (!Number.isFinite(actualTokens) || actualTokens <= 0) return previous;
  if (!Number.isFinite(chars) || chars <= 0) return previous;
  const next = actualTokens / chars;
  if (Math.abs(next - previous) / previous <= 0.1) return previous;
  return Math.min(MAX_TOKEN_RATIO, Math.max(MIN_TOKEN_RATIO, next));
}
