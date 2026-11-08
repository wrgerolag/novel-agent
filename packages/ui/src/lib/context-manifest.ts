/**
 * 发送清单（manifest）的展示口径 —— 架构 §8.1「manifest 即发送清单」。
 *
 * 边界：
 * - UI 只能依赖 shared-types（架构 §3.2），所以这里**镜像** ai-engine 的 ContextManifest
 *   字段，而不是 import 它；`CONTEXT_SEGMENT_KINDS` 仍从 shared-types 取，保证与设置页
 *   「会发送哪些内容」同一份白名单。
 * - `generations.context_manifest_json` 是历史 jsonb：老版本没有 `materialReceipts` /
 *   `requiredKinds`，字段也可能缺位。这里全部容错，解析不出段清单就返回 null，
 *   由界面明说「这次生成没有可读清单」，不拿空表冒充「什么都没发」。
 */
'use strict';

import { CONTEXT_SEGMENT_KINDS, type ContextSegmentKind } from '@novel/shared-types';

/** 段的中文名（设置页与工作台共用，勿再各自复制一份）。 */
export const SEGMENT_LABELS: Record<string, string> = {
  bible: '设定圣经（人物/世界观/时间线/伏笔）',
  outline: '当前章纲与相邻章纲',
  constraint: '记忆约束包（mustKeep / mustNot / 时间线）',
  previous_chapter: '上一章全文',
  future_plan: '后续计划边界（只作「不得提前」约束）',
  threads: '活跃叙事线索（伏笔/剧情线 ≤6）',
  summary: '近章摘要 / 卷级摘要',
  recall: '召回片段（混合检索）',
  reference: '参考书片段（≤12 条）',
  prompt: 'L1/L2/L4/L5 提示词核心',
  sample: 'L3 文风样本（2–5 段）',
  material: '灵感素材（作者精选，≤6 条，预算吃紧时先裁）',
  research: '查资料简报（仅大纲链，≤1800 token，可选）',
  output_reserve: '输出预留（不发送给模型）',
};

/**
 * 老 manifest 没有 `requiredKinds` 时的兜底，与 ai-engine/context/budget.ts 的
 * `REQUIRED_SEGMENT_KINDS` 逐字对齐（超限即失败、绝不静默截断的那几段）。
 */
const REQUIRED_FALLBACK: readonly string[] = [
  'bible',
  'outline',
  'constraint',
  'previous_chapter',
  'prompt',
];

export function segmentLabel(kind: string): string {
  return SEGMENT_LABELS[kind] ?? kind;
}

export interface ContextSegmentRow {
  readonly kind: string;
  readonly label: string;
  /** 真正发出去的条数 / 组装前的候选条数。 */
  readonly count: number;
  readonly originalCount: number;
  readonly tokens: number;
  readonly originalTokens: number;
  readonly trimmed: boolean;
  readonly required: boolean;
  readonly cacheable: boolean;
  readonly priority: number;
  readonly sourceId: string | null;
  /** 人读来源名（《书名》等）：有了它就不再显示 8 位 uuid。 */
  readonly sourceLabel: string | null;
}

export interface ContextBudgetRow {
  readonly kind: string;
  readonly label: string;
  readonly targetTokens: number;
  readonly minTokens: number;
  readonly actualTokens: number;
  /** 占模型窗口的比例（不是占 usable 的比例）。 */
  readonly ratio: number;
  readonly count: number;
  readonly maxCount: number | null;
  readonly trimmed: boolean;
}

export interface ContextTrimRow {
  readonly kind: string;
  readonly label: string;
  readonly reason: string;
  readonly fromCount: number;
  readonly toCount: number;
  readonly freedTokens: number;
}

/** 准入收据里没进上下文的那几条（Pagekin A-05）：只记编号与原因，不含正文。 */
export interface ContextOmissionRow {
  readonly kind: string;
  readonly label: string;
  readonly itemId: string;
  readonly reason: string;
}

export interface ContextView {
  readonly modelWindow: number;
  readonly usableTokens: number;
  readonly inputTokens: number;
  readonly totalTokens: number;
  readonly reservedOutputTokens: number;
  readonly ratio: number;
  readonly calibratedK: number;
  readonly trimmed: boolean;
  readonly memoryDegraded: boolean;
  readonly memoryModel: string | null;
  readonly constraintBundleHash: string | null;
  readonly segments: readonly ContextSegmentRow[];
  readonly budget: readonly ContextBudgetRow[];
  readonly trims: readonly ContextTrimRow[];
  readonly omissions: readonly ContextOmissionRow[];
  readonly admittedReceipts: number;
  /** 白名单里这次一点没发的段（老 manifest 无收据字段时的主要线索）。 */
  readonly notSent: readonly string[];
  /** 该 manifest 出自哪个 payload 版本；老库没有 materialReceipts 时界面上要说明。 */
  readonly hasReceipts: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * 组装器给「本段没有来源标识」写的哨兵值是字符串 `none`（例如设定圣经按整本算），
 * 直接显示就成了 `←none`，读起来像有个叫 none 的来源。
 */
function sourceIdOf(value: unknown): string | null {
  const text = nullableString(value);
  return text === null || text === 'none' ? null : text;
}

/** 预算占比给作者读成百分数；超过 80% 的门槛口径来自 S1-AI-05 验收。 */
export function ratioLevel(ratio: number): 'ok' | 'high' | 'over' {
  if (ratio > 1) return 'over';
  return ratio >= 0.8 ? 'high' : 'ok';
}

/**
 * 128k 窗口下小段经常只占万分之一，四舍五入就成了「0%」——
 * 那读起来像「这段没发」，而它确实发了，只是占比小。
 */
export function formatRatio(ratio: number): string {
  const rounded = Math.round(ratio * 100);
  if (rounded === 0 && ratio > 0) return '<1%';
  return `${String(rounded)}%`;
}

/**
 * 把 `generations.context_manifest_json` 折成可直接渲染的视图。
 *
 * 返回 null 表示「这份 manifest 不可读」（没有段清单），界面必须显式说明，
 * 不能画一张空表当作「这次什么都没发」。
 */
export function buildContextView(raw: Record<string, unknown> | null): ContextView | null {
  if (raw === null) return null;
  const segmentRows = asArray(raw.segments);
  if (segmentRows.length === 0) return null;

  const requiredKinds = asArray(raw.requiredKinds).filter((kind) => typeof kind === 'string');
  const required = requiredKinds.length > 0 ? requiredKinds : REQUIRED_FALLBACK;

  const segments = segmentRows.map((item) => {
    const segment = asRecord(item) ?? {};
    const kind = typeof segment.kind === 'string' ? segment.kind : 'unknown';
    return {
      kind,
      label: segmentLabel(kind),
      count: num(segment.count),
      originalCount: num(segment.originalCount),
      tokens: num(segment.tokens),
      originalTokens: num(segment.originalTokens),
      trimmed: segment.trimmed === true,
      required: required.includes(kind),
      cacheable: segment.cacheable === true,
      priority: num(segment.priority),
      sourceId: sourceIdOf(segment.sourceId),
      sourceLabel: nullableString(segment.sourceLabel),
    } satisfies ContextSegmentRow;
  });

  const budget = asArray(raw.budgetLines ?? asRecord(raw.budget)?.lines).map((item) => {
    const line = asRecord(item) ?? {};
    const kind = typeof line.kind === 'string' ? line.kind : 'unknown';
    return {
      kind,
      label: segmentLabel(kind),
      targetTokens: num(line.targetTokens),
      minTokens: num(line.minTokens),
      actualTokens: num(line.actualTokens),
      ratio: num(line.ratio),
      count: num(line.count),
      maxCount: typeof line.maxCount === 'number' && Number.isFinite(line.maxCount) ? line.maxCount : null,
      trimmed: line.trimmed === true,
    } satisfies ContextBudgetRow;
  });

  const trims = asArray(raw.trimLog).map((item) => {
    const trim = asRecord(item) ?? {};
    const kind = typeof trim.kind === 'string' ? trim.kind : 'unknown';
    return {
      kind,
      label: segmentLabel(kind),
      reason: typeof trim.reason === 'string' ? trim.reason : 'unknown',
      fromCount: num(trim.fromCount),
      toCount: num(trim.toCount),
      freedTokens: num(trim.freedTokens),
    } satisfies ContextTrimRow;
  });

  const receipts = asArray(raw.materialReceipts);
  const omissions = receipts
    .map((item) => asRecord(item) ?? {})
    .filter((receipt) => receipt.admitted !== true)
    .map((receipt) => {
      const kind = typeof receipt.kind === 'string' ? receipt.kind : 'unknown';
      return {
        kind,
        label: segmentLabel(kind),
        itemId: typeof receipt.itemId === 'string' ? receipt.itemId : '—',
        reason: typeof receipt.omissionReason === 'string' ? receipt.omissionReason : 'unknown',
      } satisfies ContextOmissionRow;
    });

  const sentKinds = new Set(segments.map((segment) => segment.kind));
  // output_reserve 是「留给输出的额度」，manifest 里有它但永远不会作为内容发送，
  // 算进「没发送的段」会让作者以为产品漏发了东西。
  const notSent = CONTEXT_SEGMENT_KINDS.filter((kind: ContextSegmentKind) => kind !== 'output_reserve')
    .filter((kind) => !sentKinds.has(kind))
    .map((kind) => segmentLabel(kind));

  return {
    modelWindow: num(raw.modelWindow),
    usableTokens: num(raw.usableTokens ?? asRecord(raw.budget)?.usableTokens),
    inputTokens: num(raw.inputTokens),
    totalTokens: num(raw.totalTokens),
    reservedOutputTokens: num(raw.reservedOutputTokens),
    ratio: num(raw.ratio),
    calibratedK: num(raw.calibratedK),
    trimmed: raw.trimmed === true,
    memoryDegraded: raw.memoryDegraded === true,
    memoryModel: nullableString(raw.memoryModel),
    constraintBundleHash: nullableString(raw.constraintBundleHash),
    segments,
    budget,
    trims,
    omissions,
    admittedReceipts: receipts.length - omissions.length,
    notSent,
    hasReceipts: receipts.length > 0,
  };
}

/** 裁剪原因的中文口径；`ladder` = 预算阶梯（架构 §7 裁剪顺序）。 */
export const TRIM_REASON_LABELS: Record<string, string> = {
  'max-count': '超出该段条数上限',
  ladder: '预算阶梯裁剪（按参考书→样本→召回→摘要的顺序）',
  unknown: '未记录原因',
};

/** 材料没进上下文的三个原因（A-05 契约）。 */
export const OMISSION_REASON_LABELS: Record<string, string> = {
  'max-count': '条数上限满了',
  budget: '预算不够，先让给优先级更高的段',
  empty: '内容是空的',
  unknown: '未记录原因',
};
