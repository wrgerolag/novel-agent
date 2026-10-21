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
  type PromptLayer,
  type PromptSegmentKey,
} from '../layers';

export const PROMPT_TOKEN_RATIO = 1.7;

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
  readonly budget?: PromptBudget | undefined;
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

export type PromptAssemblyErrorCode = 'E_PROMPT_ORDER_INVALID' | 'E_PROMPT_LAYER_INVALID';

export class PromptAssemblyError extends Error {
  readonly code: PromptAssemblyErrorCode;
  readonly httpStatus = 400;

  constructor(code: PromptAssemblyErrorCode, message: string) {
    super(message);
    this.name = 'PromptAssemblyError';
    this.code = code;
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

export function estimatePromptTokens(text: string): number {
  return Math.ceil(Array.from(text).length * PROMPT_TOKEN_RATIO);
}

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
 * 装配提示词。注意：这里**不执行纯净检查**；模板保存路径应调用
 * `assertPromptPure`（守卫在保存时同步执行，避免把审核指令带进生成）。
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
    const tokens = estimatePromptTokens(layer.content);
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
  const budgetReport =
    input.budget === undefined ? null : buildBudgetReport(input.budget, estimatePromptTokens(text));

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
    tokens: estimatePromptTokens(text),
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
  assemble(input: PromptAssembleInput): PromptBundle {
    return assemblePrompt(input);
  }
}
