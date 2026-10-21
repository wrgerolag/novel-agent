/**
 * ContextAssembler v1（架构 §8.1 / S1-AI-05）。
 *
 * 三条不可协商的行为：
 * 1. **总量 ≤ 模型窗口 × 80%**（含输出预留）；超限时按「参考书→样本→召回→摘要」
 *    严格顺序裁剪，设定圣经/章纲/约束包/提示词核心永不裁；
 * 2. 裁剪必须可审计：返回 `manifest.trimLog` + `E_CONTEXT_COMPRESSED` warning 帧，
 *    样本被裁时额外 `E_STYLE_SAMPLES_TRIMMED`；
 * 3. 裁剪到底仍超限 → 抛 `E_CONTEXT_OVERFLOW`（413），调用方不得发起模型调用。
 *
 * 纯函数：不读库、不调模型；`parts` 交给 PromptAssembler，`manifest` 落
 * `generations.context_manifest_json`。
 */
'use strict';

import {
  BUDGET_SPECS,
  scaleBudget,
  SEGMENT_ORDER,
  TRIM_ORDER,
  type ScaledBudgetLine,
} from './budget';
import { DEFAULT_TOKEN_RATIO, estimateTokens } from './token-estimator';
import type {
  BudgetLine,
  ContextBuildResult,
  ContextItem,
  ContextManifest,
  ContextPart,
  ContextSegment,
  ContextSegmentKind,
  ContextSources,
  ContextWarning,
  ContextWarningDetails,
  ContextWarningCode,
  SseWarningFrame,
  TrimEvent,
} from './types';

interface ItemToken {
  readonly item: ContextItem;
  readonly tokens: number;
}

export interface ContextAssemblerOptions {
  /** 覆盖来源里的 k（测试/校准用）。 */
  readonly k?: number;
}

export interface ContextOverflowDetail {
  readonly requiredTokens: number;
  readonly usableTokens: number;
  readonly inputBudget: number;
  readonly protectedTokens: number;
  readonly trimmableTokens: number;
  readonly hints: readonly string[];
}

export class ContextAssemblerError extends Error {
  readonly code = 'E_CONTEXT_OVERFLOW' as const;
  readonly httpStatus = 413;
  readonly detail: ContextOverflowDetail;

  constructor(message: string, detail: ContextOverflowDetail) {
    super(message);
    this.name = 'ContextAssemblerError';
    this.detail = detail;
  }
}

const LABELS: Readonly<Record<ContextSegmentKind, string>> = {
  bible: '设定圣经',
  outline: '章纲',
  constraint: '约束包',
  summary: '前文摘要',
  recall: '召回片段',
  reference: '参考书片段',
  prompt: '提示词核心',
  sample: 'L3 样本',
  output_reserve: '输出预留',
};

function toItemToken(item: ContextItem, k: number): ItemToken {
  if (item.tokens !== undefined) {
    if (!Number.isFinite(item.tokens) || item.tokens < 0) {
      throw new Error(`条目 ${item.id} 的 tokens 非法：${String(item.tokens)}`);
    }
    return { item, tokens: Math.ceil(item.tokens) };
  }
  return { item, tokens: estimateTokens(item.content, k) };
}

function toItems(items: readonly ContextItem[], k: number): ItemToken[] {
  return items.map((item) => toItemToken(item, k));
}

function sumTokens(items: readonly ItemToken[]): number {
  return items.reduce((sum, item) => sum + item.tokens, 0);
}

function firstSourceId(
  kind: ContextSegmentKind,
  sources: ContextSources,
  items: readonly ItemToken[],
): string | null {
  return sources.sourceIds?.[kind] ?? items[0]?.item.id ?? null;
}

/**
 * 段内取前 max 条；若来源多于 max，记一条 max-count 裁剪事件（同样发 warning）。
 * 调用方已按相关度排序，这里不再重排。
 */
function topN(
  all: readonly ItemToken[],
  max: number,
  kind: ContextSegmentKind,
  events: TrimEvent[],
): ItemToken[] {
  if (all.length <= max) return [...all];
  const selected = all.slice(0, max);
  const dropped = all.slice(max);
  events.push({
    kind,
    reason: 'max-count',
    fromCount: all.length,
    toCount: max,
    freedTokens: sumTokens(dropped),
  });
  return selected;
}

interface State {
  readonly bible: ItemToken[];
  readonly outline: ItemToken[];
  readonly constraint: ItemToken[];
  readonly prompt: ItemToken[];
  readonly summaryDetailAll: ItemToken[];
  summaryDetail: ItemToken[];
  readonly summaryVolume: ItemToken | null;
  readonly recallAll: ItemToken[];
  recall: ItemToken[];
  readonly referenceAll: ItemToken[];
  reference: ItemToken[];
  readonly sampleAll: ItemToken[];
  sample: ItemToken[];
  readonly maxEvents: TrimEvent[];
}

function prepareState(sources: ContextSources, k: number): State {
  const maxEvents: TrimEvent[] = [];
  const summaryDetailAll = toItems(sources.summaryDetail, k);
  const summaryVolume =
    sources.summaryVolume === undefined ? null : toItemToken(sources.summaryVolume, k);
  const referenceAll = toItems(sources.reference, k);
  const recallAll = toItems(sources.recall, k);
  const sampleAll = toItems(sources.samples, k);

  return {
    bible: toItems(sources.bible, k),
    outline: toItems(sources.outline, k),
    constraint: toItems(sources.constraint?.items ?? [], k),
    prompt: toItems(sources.promptCore, k),
    summaryDetailAll,
    summaryDetail: topN(summaryDetailAll, BUDGET_SPECS.summary.maxCount ?? 5, 'summary', maxEvents),
    summaryVolume,
    recallAll,
    recall: topN(recallAll, BUDGET_SPECS.recall.maxCount ?? 8, 'recall', maxEvents),
    referenceAll,
    reference: topN(referenceAll, BUDGET_SPECS.reference.maxCount ?? 12, 'reference', maxEvents),
    sampleAll,
    sample: topN(sampleAll, BUDGET_SPECS.sample.maxCount ?? 3, 'sample', maxEvents),
    maxEvents,
  };
}

function summaryItems(state: State): ItemToken[] {
  return state.summaryVolume === null
    ? [...state.summaryDetail]
    : [...state.summaryDetail, state.summaryVolume];
}

function inputTokensNow(state: State): number {
  return (
    sumTokens(state.bible) +
    sumTokens(state.outline) +
    sumTokens(state.constraint) +
    sumTokens(state.prompt) +
    sumTokens(summaryItems(state)) +
    sumTokens(state.recall) +
    sumTokens(state.reference) +
    sumTokens(state.sample)
  );
}

function protectedTokensNow(state: State): number {
  return (
    sumTokens(state.bible) +
    sumTokens(state.outline) +
    sumTokens(state.constraint) +
    sumTokens(state.prompt)
  );
}

function buildSegments(
  state: State,
  sources: ContextSources,
  reserveTokens: number,
): ContextSegment[] {
  const segments: ContextSegment[] = [];

  for (const kind of SEGMENT_ORDER) {
    const spec = BUDGET_SPECS[kind];
    if (kind === 'output_reserve') {
      segments.push({
        kind,
        sourceId: null,
        tokens: reserveTokens,
        originalTokens: reserveTokens,
        count: 0,
        originalCount: 0,
        trimmed: false,
        priority: spec.priority,
        cacheable: spec.cacheable,
      });
      continue;
    }
    if (kind === 'constraint' && state.constraint.length === 0) continue;

    const current: readonly ItemToken[] =
      kind === 'summary'
        ? summaryItems(state)
        : kind === 'bible'
          ? state.bible
          : kind === 'outline'
            ? state.outline
            : kind === 'constraint'
              ? state.constraint
              : kind === 'prompt'
                ? state.prompt
                : kind === 'recall'
                  ? state.recall
                  : kind === 'reference'
                    ? state.reference
                    : state.sample;

    const original: readonly ItemToken[] =
      kind === 'summary'
        ? state.summaryVolume === null
          ? state.summaryDetailAll
          : [...state.summaryDetailAll, state.summaryVolume]
        : kind === 'recall'
          ? state.recallAll
          : kind === 'reference'
            ? state.referenceAll
            : kind === 'sample'
              ? state.sampleAll
              : current;

    const tokens = sumTokens(current);
    const originalTokens = sumTokens(original);
    const sourceId =
      kind === 'constraint'
        ? sources.constraint?.hash ?? firstSourceId(kind, sources, current)
        : kind === 'summary'
          ? sources.sourceIds?.summary ?? state.summaryVolume?.item.id ?? state.summaryDetail[0]?.item.id ?? null
          : firstSourceId(kind, sources, current);

    segments.push({
      kind,
      sourceId,
      tokens,
      originalTokens,
      count: current.length,
      originalCount: original.length,
      trimmed: current.length < original.length || tokens < originalTokens,
      priority: spec.priority,
      cacheable: spec.cacheable,
    });
  }

  return segments;
}

function applyReduction(
  state: State,
  kind: 'reference' | 'sample' | 'recall' | 'summary',
  desiredCount: number,
): TrimEvent | null {
  if (kind === 'summary') {
    const fromCount = state.summaryDetail.length + (state.summaryVolume === null ? 0 : 1);
    const toCount = state.summaryVolume === null ? 0 : 1;
    if (state.summaryDetail.length === 0) return null;
    const freedTokens = sumTokens(state.summaryDetail);
    state.summaryDetail = [];
    return { kind, reason: 'ladder', fromCount, toCount, freedTokens };
  }

  const current = state[kind];
  if (current.length <= desiredCount) return null;
  const dropped = current.slice(desiredCount);
  const freedTokens = sumTokens(dropped);
  const event: TrimEvent = {
    kind,
    reason: 'ladder',
    fromCount: current.length,
    toCount: desiredCount,
    freedTokens,
  };
  state[kind] = current.slice(0, desiredCount);
  return event;
}

function overflow(
  totalTokens: number,
  usableTokens: number,
  inputBudget: number,
  protectedTokens: number,
): ContextAssemblerError {
  return new ContextAssemblerError(
    `上下文裁剪后仍超限：需要 ${String(totalTokens)} token，可用 ${String(usableTokens)}（输入预算 ${String(inputBudget)}）`,
    {
      requiredTokens: totalTokens,
      usableTokens,
      inputBudget,
      protectedTokens,
      trimmableTokens: Math.max(0, totalTokens - protectedTokens),
      hints: [
        '设定圣经/章纲/约束包/提示词核心不可裁剪',
        '请缩短这些来源，或换用更大的模型窗口',
      ],
    },
  );
}

function buildWarnings(
  segments: readonly ContextSegment[],
  trims: readonly TrimEvent[],
  usableTokens: number,
  inputTokens: number,
  totalTokens: number,
): ContextWarning[] {
  const trimmedSegments = segments.filter(
    (segment) => segment.trimmed && segment.kind !== 'output_reserve',
  );
  if (trims.length === 0 && trimmedSegments.length === 0) return [];

  const details: ContextWarningDetails = { trims, usableTokens, inputTokens, totalTokens };
  const summaryParts: string[] = [];
  for (const kind of TRIM_ORDER) {
    const segment = segments.find((candidate) => candidate.kind === kind);
    if (segment !== undefined && segment.trimmed) {
      summaryParts.push(`${LABELS[kind]} ${String(segment.originalCount)}→${String(segment.count)}`);
    }
  }
  const warnings: ContextWarning[] = [
    {
      code: 'E_CONTEXT_COMPRESSED',
      message:
        summaryParts.length === 0
          ? `上下文已压缩：可用 ${String(usableTokens)} token，实际 ${String(totalTokens)}`
          : `上下文已压缩：${summaryParts.join('，')}`,
      details,
    },
  ];

  const sample = segments.find((segment) => segment.kind === 'sample');
  if (sample !== undefined && sample.trimmed) {
    warnings.push({
      code: 'E_STYLE_SAMPLES_TRIMMED',
      message: `L3 样本已裁剪：${String(sample.originalCount)}→${String(sample.count)}（风格漂移风险）`,
      details,
    });
  }

  return warnings;
}

function buildParts(segments: readonly ContextSegment[], state: State): ContextPart[] {
  const parts: ContextPart[] = [];
  for (const segment of segments) {
    if (segment.kind === 'output_reserve') continue;
    const items: readonly ItemToken[] =
      segment.kind === 'summary'
        ? summaryItems(state)
        : segment.kind === 'bible'
          ? state.bible
          : segment.kind === 'outline'
            ? state.outline
            : segment.kind === 'constraint'
              ? state.constraint
              : segment.kind === 'prompt'
                ? state.prompt
                : segment.kind === 'recall'
                  ? state.recall
                  : segment.kind === 'reference'
                    ? state.reference
                    : state.sample;
    const content = items.map((item) => item.item.content).join('\n\n');
    if (content === '') continue;
    parts.push({
      kind: segment.kind,
      sourceId: segment.sourceId,
      content,
      tokens: segment.tokens,
      itemIds: items.map((item) => item.item.id),
      trimmed: segment.trimmed,
      priority: segment.priority,
      cacheable: segment.cacheable,
    });
  }
  return parts;
}

function buildBudgetLines(
  segments: readonly ContextSegment[],
  scaled: readonly ScaledBudgetLine[],
  modelWindow: number,
): BudgetLine[] {
  return scaled.map((line) => {
    const segment = segments.find((candidate) => candidate.kind === line.spec.kind);
    const actualTokens = segment?.tokens ?? 0;
    return {
      kind: line.spec.kind,
      priority: line.spec.priority,
      targetTokens: line.targetTokens,
      minTokens: line.minTokens,
      actualTokens,
      ratio: actualTokens / modelWindow,
      count: segment?.count ?? 0,
      maxCount: line.spec.maxCount,
      trimmed: segment?.trimmed ?? false,
    };
  });
}

/**
 * 组装上下文。裁剪到底仍超限时抛 `E_CONTEXT_OVERFLOW`（调用方不得发起模型调用）。
 */
export function buildContext(
  sources: ContextSources,
  options: ContextAssemblerOptions = {},
): ContextBuildResult {
  if (!Number.isFinite(sources.modelWindow) || sources.modelWindow <= 0) {
    throw new Error(`模型窗口非法：${String(sources.modelWindow)}`);
  }
  const k = options.k ?? sources.k ?? DEFAULT_TOKEN_RATIO;
  if (!Number.isFinite(k) || k <= 0) throw new Error(`token 系数非法：${String(k)}`);

  const usableTokens = Math.floor(sources.modelWindow * 0.8);
  if (usableTokens <= 0) throw new Error('模型窗口过小：可用 token 为 0');
  const scaled = scaleBudget(sources.modelWindow);
  const outputLine = scaled.find((line) => line.spec.kind === 'output_reserve');
  if (outputLine === undefined) throw new Error('预算表缺少 output_reserve');
  const requestedReserve = sources.outputReserveTokens;
  if (requestedReserve !== undefined && (!Number.isFinite(requestedReserve) || requestedReserve < 0)) {
    throw new Error(`输出预留非法：${String(requestedReserve)}`);
  }
  const reserveTokens = Math.max(requestedReserve ?? outputLine.targetTokens, outputLine.minTokens);
  if (reserveTokens > usableTokens) {
    throw overflow(reserveTokens, usableTokens, 0, reserveTokens);
  }
  const inputBudget = usableTokens - reserveTokens;

  const state = prepareState(sources, k);
  const trims: TrimEvent[] = [...state.maxEvents];
  const totalNow = (): number => inputTokensNow(state) + reserveTokens;

  if (protectedTokensNow(state) + reserveTokens > usableTokens) {
    throw overflow(
      protectedTokensNow(state) + reserveTokens,
      usableTokens,
      inputBudget,
      protectedTokensNow(state) + reserveTokens,
    );
  }

  if (totalNow() > usableTokens) {
    outer: for (const kind of TRIM_ORDER) {
      const targets =
        kind === 'summary' ? BUDGET_SPECS.summary.trimCounts : BUDGET_SPECS[kind].trimCounts;
      for (const target of targets) {
        const desired =
          kind === 'summary'
            ? state.summaryVolume === null
              ? 0
              : 1
            : target;
        const event = applyReduction(state, kind as 'reference' | 'sample' | 'recall' | 'summary', desired);
        if (event !== null) trims.push(event);
        if (totalNow() <= usableTokens) break outer;
      }
    }

    if (totalNow() > usableTokens) {
      throw overflow(totalNow(), usableTokens, inputBudget, protectedTokensNow(state) + reserveTokens);
    }
  }

  const segments = buildSegments(state, sources, reserveTokens);
  const inputTokens = inputTokensNow(state);
  const totalTokens = inputTokens + reserveTokens;
  const budget = {
    modelWindow: sources.modelWindow,
    usableTokens,
    reservedOutputTokens: reserveTokens,
    inputBudget,
    inputTokens,
    totalTokens,
    ratio: totalTokens / sources.modelWindow,
    lines: buildBudgetLines(segments, scaled, sources.modelWindow),
  };
  const trimmed = trims.length > 0 || segments.some((segment) => segment.trimmed);
  const manifest: ContextManifest = {
    version: 1,
    segments,
    totalTokens,
    inputTokens,
    usableTokens,
    reservedOutputTokens: reserveTokens,
    ratio: totalTokens / sources.modelWindow,
    modelWindow: sources.modelWindow,
    calibratedK: k,
    memoryDegraded: sources.constraint?.memoryDegraded ?? false,
    trimmed,
    budget,
    trimLog: trims,
    ...(sources.constraint?.hash === undefined
      ? {}
      : { constraintBundleHash: sources.constraint.hash }),
    ...(sources.constraint?.memoryModel === undefined
      ? {}
      : { memoryModel: sources.constraint.memoryModel }),
  };
  const parts = buildParts(segments, state);
  const warnings = buildWarnings(segments, trims, usableTokens, inputTokens, totalTokens);
  return { manifest, parts, warnings };
}

/** 与架构命名的 class 形态兼容；内部就是上面的纯函数。 */
export class ContextAssembler {
  constructor(private readonly options: ContextAssemblerOptions = {}) {}

  build(sources: ContextSources): ContextBuildResult {
    return buildContext(sources, this.options);
  }
}

/** warning → SSE warning 帧（§6.4）。实际写出由 server 负责。 */
export function toSseWarningFrames(warnings: readonly ContextWarning[]): SseWarningFrame[] {
  return warnings.map((warning) => ({
    event: 'warning',
    data: warning,
  }));
}

export type { ContextWarningCode };
