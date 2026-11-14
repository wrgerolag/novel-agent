/**
 * PromptAssembler（S1-AI-06 / 架构 §8.2）。
 *
 * 纯函数：把 L1–L7 + worldview 的已渲染内容按固定顺序拼接，输出：
 * - `bundleHash`：覆盖层 key/versionId/contentHash/顺序/taskKind/参数 → 任一处变化必变；
 * - `cachePrefixHash`：**只覆盖稳定前缀**（L1/L2/L5/worldview 的 contentHash + 顺序）
 *   → 动态层变化不影响前缀缓存；
 * - `budgetReport`：可选的窗口占用报告（不在此处抛超限；上下文预算由 ContextAssembler 管）。
 *
 * 稳定前缀必须连续位于最前；动态层插入稳定层之前会直接拒绝（否则前缀缓存永远失效）。
 */
'use strict';

import { createHash } from 'node:crypto';
import {
  DEFAULT_PROMPT_ORDER,
  isDynamicSegment,
  isPromptSegmentKey,
  isStableSegment,
  RETIRED_PROMPT_LAYERS,
  type PromptLayer,
  type PromptSegmentKey,
} from '../layers';

/**
 * 兜底字符→token 比例。**仅当调用方未注入 `estimate` 时使用**（S-03）。
 *
 * 真实口径由 `ai-engine/context` 的 `estimateTokens(text, k)` 注入：那里的 `k` 会按
 * 实际用量校准（`calibrateTokenRatio`），而 prompt-kit 不能反向依赖 ai-engine。
 * 两处各写一个常量时，同一个 bundle 的两份报告会给出不同 token 数——这正是 S-03 要消灭的。
 */
export const PROMPT_TOKEN_RATIO_FALLBACK = 1.7;

/** @deprecated S-03：改用注入的 `estimate`；此常量只为兼容既有引用保留。 */
export const PROMPT_TOKEN_RATIO = PROMPT_TOKEN_RATIO_FALLBACK;

/** 字符 → token 估算函数（注入点，S-03）。 */
export type PromptTokenEstimator = (text: string) => number;

export type PromptVar = string | number | boolean | null;
export type PromptVars = Readonly<Record<string, PromptVar>>;

export interface PromptLayerInput {
  readonly versionId: string;
  readonly content: string;
  /** 默认：稳定层 true、动态层 false；显式设置必须遵守该规则。 */
  readonly cacheable?: boolean;
}

export type PromptLayerInputs = Partial<Record<PromptLayer, PromptLayerInput>> & {
  readonly worldview?: PromptLayerInput;
};

export interface PromptBudget {
  readonly window: number;
  readonly reservedTokens?: number;
}

export interface PromptAssembleInput {
  readonly taskKind: string;
  readonly layers: PromptLayerInputs;
  /** 测试/A-B 用；必须包含所有已提供的层且稳定层在动态层之前。 */
  readonly order?: readonly PromptSegmentKey[] | undefined;
  readonly vars?: PromptVars | undefined;
  /**
   * 窗口预算（`window` = 模型窗口，`reservedTokens` = 给输出留的量）。
   * 传了就一定用**同一把尺子**算 token：注入的 `estimate` 优先，缺省才退到
   * `PROMPT_TOKEN_RATIO_FALLBACK`。
   */
  readonly budget?: PromptBudget | undefined;
  /** token 估算注入点（S-03）。生产路径由 ai-engine 注入校准后的实现。 */
  readonly estimate?: PromptTokenEstimator | undefined;
  /**
   * `fits === false` 时的行为（S-03）：
   * - `throw`（默认）：抛 `E_PROMPT_BUDGET_EXCEEDED`，由调用方决定报错还是砍样本；
   * - `report`：只把 `fits=false` 交给调用方（历史行为，给「先量后裁」的调用点用）。
   */
  readonly onOverflow?: 'throw' | 'report' | undefined;
}

export interface PromptSegment {
  readonly key: PromptSegmentKey;
  readonly versionId: string;
  readonly contentHash: string;
  readonly tokens: number;
  readonly cacheable: boolean;
  readonly stable: boolean;
  /** 在 assemble 结果 text 中的 UTF-16 偏移（左闭右开，不含分隔符）。 */
  readonly textStart: number;
  readonly textEnd: number;
}

export interface PromptBudgetReport {
  readonly window: number;
  readonly reservedTokens: number;
  readonly usableTokens: number;
  readonly usedTokens: number;
  readonly ratio: number;
  readonly fits: boolean;
}

export interface PromptBundle {
  readonly taskKind: string;
  readonly segments: readonly PromptSegment[];
  readonly text: string;
  readonly tokens: number;
  readonly budgetReport: PromptBudgetReport | null;
  readonly bundleHash: string;
  readonly cachePrefixHash: string;
}

export type PromptAssemblyErrorCode =
  | 'E_PROMPT_ORDER_INVALID'
  | 'E_PROMPT_LAYER_INVALID'
  | 'E_PROMPT_BUDGET_EXCEEDED';

export class PromptAssemblyError extends Error {
  readonly code: PromptAssemblyErrorCode;
  readonly httpStatus: number;
  /** 给前端的结构化细节（超预算时含 used/usable/超出量与最占位的层）。 */
  readonly details: Record<string, unknown>;

  constructor(
    code: PromptAssemblyErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PromptAssemblyError';
    this.code = code;
    this.details = details;
    // 超预算是「内容装不进窗口」，属于冲突而不是入参非法
    this.httpStatus = code === 'E_PROMPT_BUDGET_EXCEEDED' ? 409 : 400;
  }
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 规范化 JSON：对象 key 排序、数组保持顺序；用于稳定哈希。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const entry = source[key];
      if (entry === undefined) continue;
      sorted[key] = normalize(entry);
    }
    return sorted;
  }
  return value;
}

/** 未注入时的兜底估算（见 `PROMPT_TOKEN_RATIO_FALLBACK` 的说明）。 */
export const estimatePromptTokens: PromptTokenEstimator = (text) =>
  Math.ceil(Array.from(text).length * PROMPT_TOKEN_RATIO_FALLBACK);

function collectPresentLayers(layers: PromptLayerInputs): PromptSegmentKey[] {
  const keys: PromptSegmentKey[] = [];
  for (const key of Object.keys(layers)) {
    if (!isPromptSegmentKey(key)) {
      throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `未知提示词层：${key}`);
    }
    if (layers[key] !== undefined) keys.push(key);
  }
  return keys;
}

function resolveOrder(
  present: readonly PromptSegmentKey[],
  order: readonly PromptSegmentKey[] | undefined,
): PromptSegmentKey[] {
  // 退出默认装配的层（当前只有 L3）：不显式给 order 时给出可操作的解释，
  // 而不是让「层数不匹配」这种内部校验话术冒到作者眼前（S-06）。
  if (order === undefined) {
    const retired = present.filter((key) => RETIRED_PROMPT_LAYERS.includes(key));
    if (retired.length > 0) {
      throw new PromptAssemblyError(
        'E_PROMPT_ORDER_INVALID',
        `${retired.join(',')} 已退出默认提示词装配：样本改由上下文 sample 段承载` +
          `（按章召回、带来源、可裁剪）。若要做 A/B 对比，请显式传 order 明确包含它`,
      );
    }
  }
  const resolved = order === undefined
    ? DEFAULT_PROMPT_ORDER.filter((key) => present.includes(key))
    : [...order];

  if (resolved.length !== present.length) {
    throw new PromptAssemblyError(
      'E_PROMPT_ORDER_INVALID',
      `order 必须包含且只包含已提供的层：提供 ${present.join(',')}，order ${resolved.join(',')}`,
    );
  }
  const seen = new Set<PromptSegmentKey>();
  for (const key of resolved) {
    if (!present.includes(key)) {
      throw new PromptAssemblyError('E_PROMPT_ORDER_INVALID', `order 含未提供的层：${key}`);
    }
    if (seen.has(key)) {
      throw new PromptAssemblyError('E_PROMPT_ORDER_INVALID', `order 含重复层：${key}`);
    }
    seen.add(key);
  }

  const firstDynamic = resolved.findIndex((key) => isDynamicSegment(key));
  const lastStable = resolved.reduce(
    (last, key, index) => (isStableSegment(key) ? index : last),
    -1,
  );
  if (firstDynamic !== -1 && lastStable > firstDynamic) {
    throw new PromptAssemblyError(
      'E_PROMPT_ORDER_INVALID',
      `稳定前缀必须连续位于最前：稳定层最后位置 ${String(lastStable)}，动态层起始位置 ${String(firstDynamic)}`,
    );
  }
  return resolved;
}

function resolveCacheable(key: PromptSegmentKey, input: PromptLayerInput): boolean {
  const stable = isStableSegment(key);
  const cacheable = input.cacheable ?? stable;
  if (stable && cacheable !== true) {
    throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `稳定层 ${key} 必须 cacheable=true`);
  }
  if (!stable && cacheable !== false) {
    throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `动态层 ${key} 必须 cacheable=false`);
  }
  return cacheable;
}

/**
 * 装配提示词：稳定层在前、动态层在后，产出 bundleHash / cachePrefixHash / budgetReport。
 */
export function assemblePrompt(input: PromptAssembleInput): PromptBundle {
  if (input.taskKind.trim() === '') {
    throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', 'taskKind 不能为空');
  }
  const present = collectPresentLayers(input.layers);
  if (present.length === 0) {
    throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', '至少提供一个提示词层');
  }
  const order = resolveOrder(present, input.order);
  const estimate = input.estimate ?? estimatePromptTokens;

  const segments: PromptSegment[] = [];
  const textParts: string[] = [];
  let cursor = 0;

  for (const key of order) {
    const layer = input.layers[key];
    if (layer === undefined) {
      throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `缺少层内容：${key}`);
    }
    if (layer.versionId.trim() === '') {
      throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `层 ${key} 缺少 versionId`);
    }
    if (layer.content === '') {
      throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `层 ${key} 内容为空`);
    }
    const stable = isStableSegment(key);
    const cacheable = resolveCacheable(key, layer);
    const contentHash = sha256Hex(layer.content);
    const tokens = estimate(layer.content);
    const textStart = cursor;
    const textEnd = textStart + layer.content.length;
    segments.push({
      key,
      versionId: layer.versionId,
      contentHash,
      tokens,
      cacheable,
      stable,
      textStart,
      textEnd,
    });
    textParts.push(layer.content);
    cursor = textEnd + 2; // 分隔符 "\n\n"
  }

  const text = textParts.join('\n\n');
  const totalTokens = estimate(text);
  const budgetReport =
    input.budget === undefined ? null : buildBudgetReport(input.budget, totalTokens);

  /**
   * S-03：超预算不再只写进一个没人读的 `fits=false`。
   * 提示词层是必需项（L1/L2/L5/L4 缺一不可），装不进窗口就是装不进——
   * 报 409 并说清「哪层最占位、超出多少」，而不是等上下文装配完再由硬上限兜底。
   */
  if (budgetReport !== null && !budgetReport.fits && (input.onOverflow ?? 'throw') === 'throw') {
    const heaviest = [...segments]
      .sort((left, right) => right.tokens - left.tokens)
      .slice(0, 3)
      .map((segment) => `${segment.key}≈${String(segment.tokens)}`)
      .join('、');
    throw new PromptAssemblyError(
      'E_PROMPT_BUDGET_EXCEEDED',
      `提示词层占 ${String(budgetReport.usedTokens)} token，超出可用 ${String(budgetReport.usableTokens)}` +
        `（窗口 ${String(budgetReport.window)}，为输出预留 ${String(budgetReport.reservedTokens)}），` +
        `超出 ${String(budgetReport.usedTokens - budgetReport.usableTokens)}；占位最多：${heaviest}`,
      {
        usedTokens: budgetReport.usedTokens,
        usableTokens: budgetReport.usableTokens,
        window: budgetReport.window,
        reservedTokens: budgetReport.reservedTokens,
        overflowTokens: budgetReport.usedTokens - budgetReport.usableTokens,
        heaviestSegments: [...segments]
          .sort((left, right) => right.tokens - left.tokens)
          .slice(0, 3)
          .map((segment) => ({ key: segment.key, tokens: segment.tokens })),
        hints: [
          '缩短 L1/L2/L4/L5 模板，或换窗口更大的模型',
          '降低本章输出上限（给提示词腾出窗口）',
          '减少参与本章的参考书/素材条数',
        ],
      },
    );
  }

  const hashPayload = {
    v: 1,
    taskKind: input.taskKind,
    order,
    layers: segments.map((segment) => ({
      key: segment.key,
      versionId: segment.versionId,
      contentHash: segment.contentHash,
    })),
    vars: input.vars ?? {},
    budget:
      input.budget === undefined
        ? null
        : {
            window: input.budget.window,
            reservedTokens: input.budget.reservedTokens ?? 0,
          },
  };
  const bundleHash = sha256Hex(canonicalJson(hashPayload));

  const prefix = segments
    .filter((segment) => segment.stable)
    .map((segment) => ({ key: segment.key, contentHash: segment.contentHash }));
  const cachePrefixHash = sha256Hex(canonicalJson({ v: 1, prefix }));

  return {
    taskKind: input.taskKind,
    segments,
    text,
    tokens: totalTokens,
    budgetReport,
    bundleHash,
    cachePrefixHash,
  };
}

function buildBudgetReport(budget: PromptBudget, usedTokens: number): PromptBudgetReport {
  if (!Number.isFinite(budget.window) || budget.window <= 0) {
    throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `预算窗口非法：${String(budget.window)}`);
  }
  const reserved = budget.reservedTokens ?? 0;
  if (!Number.isFinite(reserved) || reserved < 0) {
    throw new PromptAssemblyError('E_PROMPT_LAYER_INVALID', `reservedTokens 非法：${String(reserved)}`);
  }
  const window = Math.floor(budget.window);
  const usable = Math.max(0, Math.floor(window * 0.8) - Math.floor(reserved));
  return {
    window,
    reservedTokens: Math.floor(reserved),
    usableTokens: usable,
    usedTokens,
    ratio: usedTokens / window,
    fits: usedTokens <= usable,
  };
}

export class PromptAssembler {
  /** 注入 token 估算（S-03）；不注入时退到 `estimatePromptTokens`。 */
  constructor(private readonly options: { readonly estimate?: PromptTokenEstimator } = {}) {}

  assemble(input: PromptAssembleInput): PromptBundle {
    // 单次调用显式传入的 estimate 优先（测试/A-B 用），否则用构造时注入的
    if (input.estimate !== undefined || this.options.estimate === undefined) {
      return assemblePrompt(input);
    }
    return assemblePrompt({ ...input, estimate: this.options.estimate });
  }
}
