/**
 * 计价（S2-API-02；架构 §11「计量单位」/ PRD FR-14）。
 *
 * 口径（不允许在别处另写一份）：
 * 1. `cost_micro = round(missIn/1e6 × priceIn × mult + hitIn/1e6 × priceHit × mult + out/1e6 × priceOut × mult)`，
 *    全程 `bigint`，不经过 float（float 累加 10 万章会漂）。
 * 2. 缓存命中价缺失时**按未命中价计**（保守上界，宁可高估不低估）。
 * 3. 峰谷倍率按**服务器本地时间**判定窗口（个人自用单机，不做时区换算；售卖前需改为
 *    `price_table` 显式时区）。
 * 4. 无价目表 → 调用方传 `null`，只记 token、`cost_micro=0`（PRD 13.2）。
 */
'use strict';

/** 价格窗口：命中即用该倍率；不在任何窗口 → `defaultMultiplier`。`days` 用 0=周日。 */
export interface PriceWindow {
  readonly days?: readonly number[];
  readonly start: string;
  readonly end: string;
  readonly multiplier: number;
}

export interface PriceRule {
  readonly inputPer1mMicro: bigint;
  readonly outputPer1mMicro: bigint;
  /** 缓存命中输入价；null/缺省 = 按未命中价计。 */
  readonly cacheHitInputPer1mMicro?: bigint | null;
  readonly defaultMultiplier?: number;
  /** 支持跨零点（start > end）。 */
  readonly windows?: readonly PriceWindow[];
}

export interface CostInput {
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheHitInputTokens?: number;
  readonly rule: PriceRule;
  /** 计价时点（决定峰谷）；缺省 now。 */
  readonly at?: Date;
}

const MILLI = 1000n;
const MILLION = 1_000_000n;

function toMicro(value: bigint | number | string | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0n;
    return BigInt(Math.round(value));
  }
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

/** "HH:mm" → 当日分钟数；非法返回 null。 */
function parseClock(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim());
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** 时点倍率（本地时间；窗口含头不含尾）。 */
export function multiplierAt(rule: PriceRule, at: Date = new Date()): number {
  const windows = rule.windows ?? [];
  if (windows.length === 0) return rule.defaultMultiplier ?? 1;
  const minutes = at.getHours() * 60 + at.getMinutes();
  const day = at.getDay();
  for (const window of windows) {
    if (window.days !== undefined && window.days.length > 0 && !window.days.includes(day)) continue;
    const start = parseClock(window.start);
    const end = parseClock(window.end);
    if (start === null || end === null) continue;
    const inWindow =
      start <= end
        ? minutes >= start && minutes < end
        : minutes >= start || minutes < end; // 跨零点
    if (inWindow) return window.multiplier;
  }
  return rule.defaultMultiplier ?? 1;
}

/** 单段计费：tokens × 每百万价 × 倍率，四舍五入到微元。 */
function charge(tokens: number, perMillionMicro: bigint, multiplier: number): bigint {
  if (tokens <= 0 || perMillionMicro <= 0n) return 0n;
  const multMilli = BigInt(Math.max(0, Math.round(multiplier * 1000)));
  const numerator = BigInt(Math.trunc(tokens)) * perMillionMicro * multMilli;
  const denominator = MILLION * MILLI;
  return (numerator + denominator / 2n) / denominator;
}

/** 一次调用的成本（微元）。 */
export function computeCostMicro(input: CostInput): bigint {
  const tokensIn = Math.max(0, Math.trunc(input.tokensIn));
  const tokensOut = Math.max(0, Math.trunc(input.tokensOut));
  const hitTokens = Math.min(Math.max(0, Math.trunc(input.cacheHitInputTokens ?? 0)), tokensIn);
  const missTokens = tokensIn - hitTokens;
  const multiplier = multiplierAt(input.rule, input.at ?? new Date());
  const hitPrice = input.rule.cacheHitInputPer1mMicro ?? input.rule.inputPer1mMicro;
  return (
    charge(missTokens, input.rule.inputPer1mMicro, multiplier) +
    charge(hitTokens, toMicro(hitPrice), multiplier) +
    charge(tokensOut, input.rule.outputPer1mMicro, multiplier)
  );
}

/**
 * 预请求估算（FR-14「预估误差 ≤15%」）。
 * `contextTokens` 由上下文组装器的 token 估算给出；输出按 `wordTarget × 1.8` token。
 */
export function estimateCostMicro(input: {
  readonly contextTokens: number;
  readonly outputTokens?: number;
  readonly rule: PriceRule;
  readonly at?: Date;
}): bigint {
  return computeCostMicro({
    tokensIn: input.contextTokens,
    tokensOut: input.outputTokens ?? 0,
    rule: input.rule,
    ...(input.at === undefined ? {} : { at: input.at }),
  });
}

/** 单价表行 → 计价规则（DB 的 bigint 列以字符串读回）。 */
export function priceRuleFromRow(row: {
  readonly inputPer1mMicro: bigint | string | number;
  readonly outputPer1mMicro: bigint | string | number;
  readonly cacheHitInputPer1mMicro?: bigint | string | number | null;
  readonly peakMultiplier?: number | string | null;
  readonly windows?: readonly PriceWindow[] | null;
}): PriceRule {
  const peak = row.peakMultiplier === null || row.peakMultiplier === undefined
    ? 1
    : typeof row.peakMultiplier === 'number'
      ? row.peakMultiplier
      : Number(row.peakMultiplier);
  return {
    inputPer1mMicro: toMicro(row.inputPer1mMicro),
    outputPer1mMicro: toMicro(row.outputPer1mMicro),
    cacheHitInputPer1mMicro:
      row.cacheHitInputPer1mMicro === null || row.cacheHitInputPer1mMicro === undefined
        ? null
        : toMicro(row.cacheHitInputPer1mMicro),
    defaultMultiplier: Number.isFinite(peak) && peak > 0 ? peak : 1,
    windows: row.windows ?? [],
  };
}
