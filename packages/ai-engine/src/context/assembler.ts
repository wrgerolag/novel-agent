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
  REQUIRED_SEGMENT_KINDS,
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
  MaterialReceipt,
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

/** 段类型的中文标题：裁剪提示与「会发送哪些内容」清单共用这一份，禁止各处再写一份。 */
export const CONTEXT_SECTION_LABELS: Readonly<Record<ContextSegmentKind, string>> = {
  bible: '设定圣经',
  outline: '章纲',
  constraint: '约束包',
  previous_chapter: '上一章全文',
  future_plan: '后续计划边界',
  threads: '活跃叙事线索',
  summary: '前文摘要',
  recall: '召回片段',
  reference: '参考书片段',
  prompt: '提示词核心',
  sample: 'L3 样本',
  material: '灵感素材',
  research: '查资料简报',
  output_reserve: '输出预留',
};

function toItemToken(item: ContextItem, k: number): ItemToken {
  if (item.tokens !== undefined) {
    if (!Number.isFinite(item.tokens) || item.tokens < 0) {
      throw new Error(`条目 ${item.id} 的 tokens 非法：${String(item.tokens)}`);
    }
    // 显式 tokens 只能当「调用方的粗估」，不能信任到比正文估算还小。
    // 历史上圣经写死 80/60/20、章纲写死 160、素材写死 80，而这几段多是
    // REQUIRED_SEGMENT_KINDS（超限即失败、绝不静默裁剪）：真实占用被系统性低估后，
    // 预算不裁剪、不触发 413，manifest 也少报一截，实际 prompt 却已经超窗。
    // 取 max 让「写死的常数」最多是高估提示、永远不会成为低估的后门。
    return { item, tokens: Math.max(Math.ceil(item.tokens), estimateTokens(item.content, k)) };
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
  readonly previousChapter: ItemToken[];
  futurePlan: ItemToken[];
  readonly threadsAll: ItemToken[];
  threads: ItemToken[];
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
  readonly materialAll: ItemToken[];
  material: ItemToken[];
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
  const materialAll = toItems(sources.material ?? [], k);
  const threadsAll = toItems(sources.threads ?? [], k);

  return {
    bible: toItems(sources.bible, k),
    outline: toItems(sources.outline, k),
    constraint: toItems(sources.constraint?.items ?? [], k),
    previousChapter: toItems(sources.previousChapter ?? [], k),
    futurePlan: topN(
      toItems(sources.futurePlan ?? [], k),
      BUDGET_SPECS.future_plan.maxCount ?? 1,
      'future_plan',
      maxEvents,
    ),
    threadsAll,
    threads: topN(threadsAll, BUDGET_SPECS.threads.maxCount ?? 6, 'threads', maxEvents),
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
    materialAll,
    material: topN(materialAll, BUDGET_SPECS.material.maxCount ?? 6, 'material', maxEvents),
    maxEvents,
  };
}

function summaryItems(state: State): ItemToken[] {
  return state.summaryVolume === null
    ? [...state.summaryDetail]
    : [...state.summaryDetail, state.summaryVolume];
}

/** 当前（裁剪后）该段的条目；switch 显式列出，避免段类型扩展时漏改。 */
function currentItems(state: State, kind: ContextSegmentKind): readonly ItemToken[] {
  switch (kind) {
    case 'bible':
      return state.bible;
    case 'outline':
      return state.outline;
    case 'constraint':
      return state.constraint;
    case 'previous_chapter':
      return state.previousChapter;
    case 'future_plan':
      return state.futurePlan;
    case 'threads':
      return state.threads;
    case 'summary':
      return summaryItems(state);
    case 'recall':
      return state.recall;
    case 'reference':
      return state.reference;
    case 'prompt':
      return state.prompt;
    case 'sample':
      return state.sample;
    case 'material':
      return state.material;
    default:
      return [];
  }
}

/** 裁剪前的全部候选（用于 manifest 的 originalCount 与收据）。 */
function originalItems(state: State, kind: ContextSegmentKind): readonly ItemToken[] {
  switch (kind) {
    case 'summary':
      return state.summaryVolume === null
        ? state.summaryDetailAll
        : [...state.summaryDetailAll, state.summaryVolume];
    case 'recall':
      return state.recallAll;
    case 'reference':
      return state.referenceAll;
    case 'sample':
      return state.sampleAll;
    case 'material':
      return state.materialAll;
    case 'threads':
      return state.threadsAll;
    default:
      return currentItems(state, kind);
  }
}

function inputTokensNow(state: State): number {
  return (
    sumTokens(state.bible) +
    sumTokens(state.outline) +
    sumTokens(state.constraint) +
    sumTokens(state.previousChapter) +
    sumTokens(state.futurePlan) +
    sumTokens(state.threads) +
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
    sumTokens(state.previousChapter) +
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

    const current = currentItems(state, kind);
    // 空段不写 manifest（约束包与 v1.3 新增段都遵循这一条）。
    if (current.length === 0) continue;

    const original = originalItems(state, kind);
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
      // 有「人读名字」就一起写进清单：上下文页要显示《书名》，不是 8 位 uuid
      sourceLabel: sources.sourceLabels?.[kind] ?? null,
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
  kind: 'reference' | 'sample' | 'recall' | 'material' | 'threads' | 'future_plan' | 'summary',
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

  const current = kind === 'threads' ? state.threads : kind === 'future_plan' ? state.futurePlan : state[kind];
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
  if (kind === 'threads') state.threads = current.slice(0, desiredCount);
  else if (kind === 'future_plan') state.futurePlan = current.slice(0, desiredCount);
  else state[kind] = current.slice(0, desiredCount);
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
        '必需段（设定圣经/章纲/约束包/上一章全文/提示词核心）不可裁剪',
        '请精简设定、缩短上一章或换用更大的模型窗口',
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
  // 摘要必须从裁剪记录推导，不能从 segments 找：整段被让出（count=0）时该段不在 segments 里，
  // 按旧写法「参考书 12→0」「样本 3→0」会整条从文案里消失——发生了却说没发生。
  const trimSummaryOf = (kind: (typeof TRIM_ORDER)[number]): string | null => {
    const events = trims.filter((event) => event.kind === kind);
    if (events.length === 0) return null;
    const first = events[0]!;
    const last = events[events.length - 1]!;
    return `${CONTEXT_SECTION_LABELS[kind]} ${String(first.fromCount)}→${String(last.toCount)}`;
  };
  const summaryParts: string[] = [];
  for (const kind of TRIM_ORDER) {
    const line = trimSummaryOf(kind);
    if (line !== null) summaryParts.push(line);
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

  // 样本被整段让出时 segments 里已经没有它，旧写法会让「裁得最狠」的那次反而没有警告。
  const sampleLine = trimSummaryOf('sample');
  if (sampleLine !== null) {
    warnings.push({
      code: 'E_STYLE_SAMPLES_TRIMMED',
      message: `L3 样本已裁剪：${sampleLine.replace(`${CONTEXT_SECTION_LABELS.sample} `, '')}（风格漂移风险）`,
      details,
    });
  }

  return warnings;
}

function buildParts(segments: readonly ContextSegment[], state: State): ContextPart[] {
  const parts: ContextPart[] = [];
  for (const segment of segments) {
    if (segment.kind === 'output_reserve') continue;
    const items = currentItems(state, segment.kind);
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

/**
 * 材料准入收据（A-05）：记录每段候选是否入上下文、删因、来源 revision/hash。
 * 只记编号，不复制正文；正文仍只在 parts 里。
 */
function buildReceipts(state: State): MaterialReceipt[] {
  const receipts: MaterialReceipt[] = [];
  for (const kind of SEGMENT_ORDER) {
    if (kind === 'output_reserve') continue;
    const all = originalItems(state, kind);
    if (all.length === 0) continue;
    const admitted = new Set(currentItems(state, kind).map((entry) => entry.item.id));
    const max = BUDGET_SPECS[kind].maxCount;
    all.forEach((entry, index) => {
      const id = entry.item.id;
      const isAdmitted = admitted.has(id);
      const revision = entry.item.meta?.revision;
      const contentHash = entry.item.meta?.contentHash;
      receipts.push({
        kind,
        itemId: id,
        units: entry.tokens,
        admitted: isAdmitted,
        ...(isAdmitted
          ? {}
          : { omissionReason: max !== null && index >= max ? ('max-count' as const) : ('budget' as const) }),
        ...(typeof revision === 'string' ? { revision } : {}),
        ...(typeof contentHash === 'string' ? { contentHash } : {}),
      });
    });
  }
  return receipts;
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
  // 调用方按「单章目标字数」算出的预留（runtime 传 estimateOutputTokensForChars）就是
  // 网关请求里的 max_tokens，二者必须同值。以前这里再取一次 max(minTokens)，
  // 128K 窗口下把 2824 抬到 5000：多出的 2176 token 既不发给模型、也不算输出，
  // 只是白白压掉可用输入，还让清单里的「输出预留」比真实上限虚高一倍。
  // 只有调用方没给预算时才回落到按比例缩放的目标值。
  const reserveTokens = requestedReserve ?? outputLine.targetTokens;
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
        const event = applyReduction(
          state,
          kind as 'reference' | 'sample' | 'recall' | 'threads' | 'future_plan' | 'summary',
          desired,
        );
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
    materialReceipts: buildReceipts(state),
    requiredKinds: REQUIRED_SEGMENT_KINDS,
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
