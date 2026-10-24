/**
 * 批次 6.3：段落 ↔ 章纲条目对齐（「diff 挂章纲」）。
 *
 * 为什么不是简单的「按段序平均分配」：一章通常 20–60 段、章纲只有 3–8 条事件，
 * 段落长度差异极大（一段对白 8 字、一段回忆 400 字），均分必然把 A 事件的批注挂到 B 事件上。
 *
 * 这里用**单调分段对齐**：事件按发生顺序排列，段落也按顺序排列，于是问题变成
 * 「在段落序列上切 K-1 刀，使每段与对应事件的字面重合度之和最大」——
 * 经典 O(K·P²) 动态规划。中文按字二元组（bigram）计权重，跨事件高频的二元组
 * （比如主角名）自动降权，避免所有段落都被吸到同一条事件上。
 *
 * 对齐是**确定性**的（零 token、不调模型），且**宁少勿滥**：
 * 相似度低于阈值就判「未对上章纲」，不拿顺序硬猜。
 */
'use strict';

export interface OutlineEventRef {
  /** 0 起的序号（数组下标，与章纲条目一一对应）。 */
  readonly index: number;
  readonly text: string;
}

export type AnchorConfidence = 'high' | 'medium' | 'low';

export interface ParagraphAnchor {
  readonly paragraphIndex: number;
  /** null = 没对上任何事件（文本与章纲无字面交集）。 */
  readonly eventIndex: number | null;
  readonly score: number;
  /** 与次优事件的差；只有一条事件时等于 score。 */
  readonly margin: number;
  readonly confidence: AnchorConfidence;
}

export interface HunkAnchor {
  readonly kind: 'event' | 'span' | 'none';
  /** kind != 'none' 时有效（0 起）。 */
  readonly from: number;
  readonly to: number;
  readonly confidence: AnchorConfidence;
}

/** 低于这个相似度就不归属——宁可显示「未对上」，也不把批注挂错段。 */
const MIN_SIGNAL = 0.05;
const HIGH_SCORE = 0.34;
const MEDIUM_SCORE = 0.16;
const HIGH_MARGIN = 0.06;

const PUNCTUATION = /[\s\p{P}\p{S}]/gu;

function normalize(text: string): string {
  return text.replace(PUNCTUATION, '').toLowerCase();
}

function gramsOf(normalized: string): string[] {
  if (normalized === '') return [];
  if (normalized.length === 1) return [normalized];
  const grams: string[] = [];
  for (let index = 0; index + 1 < normalized.length; index += 1) {
    grams.push(normalized.slice(index, index + 2));
  }
  return grams;
}

/** 章纲事件可能是字符串，也可能是 `{text}` / `{event}` / `{description}` 形态。 */
export function outlineEvents(raw: unknown): readonly OutlineEventRef[] {
  if (!Array.isArray(raw)) return [];
  const events: OutlineEventRef[] = [];
  for (const item of raw) {
    const text = eventTextOf(item);
    if (text !== '') events.push({ index: events.length, text });
  }
  return events;
}

function eventTextOf(item: unknown): string {
  if (typeof item === 'string') return item.trim();
  if (typeof item === 'number') return String(item);
  if (typeof item === 'object' && item !== null) {
    const record = item as Record<string, unknown>;
    for (const key of ['text', 'event', 'description', 'summary', 'content', 'name']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  }
  return '';
}

interface EventFeature {
  readonly entries: readonly (readonly [string, number])[];
  readonly total: number;
}

/** 二元组权重：在所有事件里都出现的（主角名之类）降权，只属于一条事件的加权。 */
function buildFeatures(events: readonly OutlineEventRef[]): readonly EventFeature[] {
  const sets = events.map((event) => new Set(gramsOf(normalize(event.text))));
  const documentFrequency = new Map<string, number>();
  for (const set of sets) {
    for (const gram of set) documentFrequency.set(gram, (documentFrequency.get(gram) ?? 0) + 1);
  }
  const totalEvents = Math.max(events.length, 1);
  return sets.map((set) => {
    const entries = [...set].map((gram) => {
      const df = documentFrequency.get(gram) ?? 1;
      return [gram, Math.log(1 + totalEvents / df)] as const;
    });
    const total = entries.reduce((sum, entry) => sum + entry[1], 0);
    return { entries, total };
  });
}

function similarity(paragraphGrams: ReadonlySet<string>, feature: EventFeature): number {
  if (feature.total <= 0) return 0;
  let hit = 0;
  for (const [gram, weight] of feature.entries) {
    if (paragraphGrams.has(gram)) hit += weight;
  }
  return hit / feature.total;
}

/**
 * 单调分段 DP：把 P 段切成 K 段（允许空段，但空段得 0 分），使总和最大。
 * 返回 `boundaries[k]` = 第 k 条事件分到的第一段下标。
 */
function bestBoundaries(prefix: readonly (readonly number[])[], paragraphs: number, events: number): number[] {
  const NEGATIVE = Number.NEGATIVE_INFINITY;
  const dp: number[][] = Array.from({ length: events + 1 }, () => new Array<number>(paragraphs + 1).fill(NEGATIVE));
  const back: number[][] = Array.from({ length: events + 1 }, () => new Array<number>(paragraphs + 1).fill(-1));
  dp[0]![0] = 0;
  for (let k = 1; k <= events; k += 1) {
    for (let i = 0; i <= paragraphs; i += 1) {
      let best = NEGATIVE;
      let bestFrom = -1;
      for (let j = 0; j <= i; j += 1) {
        const previous = dp[k - 1]![j] ?? NEGATIVE;
        if (previous === NEGATIVE) continue;
        const segment = (prefix[k - 1]![i] ?? 0) - (prefix[k - 1]![j] ?? 0);
        const candidate = previous + segment;
        // 严格大于：分数相同时保留最早切的方案（更靠前的事件先拿段落）。
        if (candidate > best + 1e-12) {
          best = candidate;
          bestFrom = j;
        }
      }
      dp[k]![i] = best;
      back[k]![i] = bestFrom;
    }
  }
  const boundaries = new Array<number>(events).fill(0);
  let cursor = paragraphs;
  for (let k = events; k >= 1; k -= 1) {
    const from = back[k]![cursor] ?? -1;
    boundaries[k - 1] = from < 0 ? 0 : from;
    cursor = from < 0 ? 0 : from;
  }
  return boundaries;
}

function confidenceOf(score: number, margin: number): AnchorConfidence {
  if (score >= HIGH_SCORE && margin >= HIGH_MARGIN) return 'high';
  if (score >= MEDIUM_SCORE) return 'medium';
  return 'low';
}

/**
 * 把每段正文对齐到章纲事件。
 *
 * @param paragraphs 已按空行切好的段落（与 `splitParagraphs` 同口径）
 * @param events     本章章纲事件（有序）
 */
export function alignParagraphs(
  paragraphs: readonly string[],
  events: readonly OutlineEventRef[],
): readonly ParagraphAnchor[] {
  if (paragraphs.length === 0) return [];
  if (events.length === 0) {
    return paragraphs.map((_, index) => ({
      paragraphIndex: index,
      eventIndex: null,
      score: 0,
      margin: 0,
      confidence: 'low' as const,
    }));
  }

  const features = buildFeatures(events);
  const paragraphGrams = paragraphs.map((paragraph) => new Set(gramsOf(normalize(paragraph))));
  const sims: number[][] = paragraphGrams.map((set) => features.map((feature) => similarity(set, feature)));

  const prefix: number[][] = features.map((_, eventIndex) => {
    const row = new Array<number>(paragraphs.length + 1).fill(0);
    for (let index = 0; index < paragraphs.length; index += 1) {
      row[index + 1] = (row[index] ?? 0) + (sims[index]?.[eventIndex] ?? 0);
    }
    return row;
  });

  const boundaries = bestBoundaries(prefix, paragraphs.length, events.length);
  const assignment = new Array<number>(paragraphs.length).fill(events.length - 1);
  for (let k = 0; k < events.length; k += 1) {
    const start = boundaries[k] ?? 0;
    const end = k + 1 < events.length ? (boundaries[k + 1] ?? paragraphs.length) : paragraphs.length;
    for (let index = start; index < end; index += 1) assignment[index] = k;
  }

  return paragraphs.map((_, index) => {
    const row = sims[index] ?? [];
    const eventIndex = assignment[index] ?? 0;
    const score = row[eventIndex] ?? 0;
    const sorted = [...row].sort((a, b) => b - a);
    const margin = sorted.length <= 1 ? score : score - (sorted[1] ?? 0);
    if (score < MIN_SIGNAL) {
      return { paragraphIndex: index, eventIndex: null, score, margin, confidence: 'low' as const };
    }
    return { paragraphIndex: index, eventIndex, score, margin, confidence: confidenceOf(score, margin) };
  });
}

/** 一个改动块（若干连续段落）落在哪条事件上；跨事件时给区间。 */
export function anchorForRange(
  anchors: readonly ParagraphAnchor[],
  start: number,
  end: number,
): HunkAnchor {
  const inRange = anchors.slice(Math.max(start, 0), Math.max(end, 0));
  const assigned = inRange.filter((anchor) => anchor.eventIndex !== null);
  if (assigned.length === 0) {
    return { kind: 'none', from: 0, to: 0, confidence: 'low' };
  }
  const indices = assigned.map((anchor) => anchor.eventIndex as number);
  const from = Math.min(...indices);
  const to = Math.max(...indices);
  const rank: Readonly<Record<AnchorConfidence, number>> = { low: 0, medium: 1, high: 2 };
  const weakest = assigned.reduce<AnchorConfidence>(
    (current, anchor) => (rank[anchor.confidence] < rank[current] ? anchor.confidence : current),
    'high',
  );
  return { kind: from === to ? 'event' : 'span', from, to, confidence: weakest };
}
