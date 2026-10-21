/**
 * Reciprocal Rank Fusion（RRF，k=60；ADR-05 决策 4）。
 *
 * 为什么用 RRF 而不是分数加权：向量余弦与 `word_similarity` 不在同一个量纲，
 * 归一化会引入新的可调参数；RRF 只看**名次**，对两路分数尺度天然免疫。
 */
'use strict';

export const RRF_K = 60;

export interface RankedItem<T> {
  readonly id: string;
  readonly value: T;
}

export interface RankedList<T> {
  readonly route: string;
  readonly items: readonly RankedItem<T>[];
}

export interface FusedItem<T> {
  readonly id: string;
  readonly value: T;
  readonly score: number;
  /** 命中的路由（按字典序，便于断言与日志稳定）。 */
  readonly routes: readonly string[];
  /** 各路由内的名次（1-based），排障用。 */
  readonly ranks: Readonly<Record<string, number>>;
}

export interface FusionOptions<T> {
  /** RRF 平滑常数（默认 60）。 */
  readonly k?: number;
  /** 返回条数（默认 8）。 */
  readonly limit?: number;
  /** 融合后的加权（如命中章纲人物/地点 ×1.2）；只影响排序，不改变名次表。 */
  readonly boost?: (item: T, id: string) => number;
}

interface Bucket<T> {
  value: T;
  score: number;
  routes: Set<string>;
  ranks: Record<string, number>;
}

/**
 * 融合多路排名。同一路内的重复 id 只计第一次名次（避免同路自叠加）。
 */
export function reciprocalRankFusion<T>(
  lists: readonly RankedList<T>[],
  options: FusionOptions<T> = {},
): FusedItem<T>[] {
  const k = options.k ?? RRF_K;
  const limit = options.limit ?? 8;
  if (!Number.isInteger(k) || k <= 0) throw new Error(`RRF k 非法：${String(k)}`);
  if (!Number.isInteger(limit) || limit <= 0) throw new Error(`RRF limit 非法：${String(limit)}`);

  const buckets = new Map<string, Bucket<T>>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.items.forEach((item, index) => {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      const rank = index + 1;
      const contribution = 1 / (k + rank);
      const existing = buckets.get(item.id);
      if (existing === undefined) {
        buckets.set(item.id, {
          value: item.value,
          score: contribution,
          routes: new Set([list.route]),
          ranks: { [list.route]: rank },
        });
      } else {
        existing.score += contribution;
        existing.routes.add(list.route);
        existing.ranks[list.route] = rank;
      }
    });
  }

  const fused: FusedItem<T>[] = [];
  for (const [id, bucket] of buckets) {
    const multiplier = options.boost?.(bucket.value, id) ?? 1;
    fused.push({
      id,
      value: bucket.value,
      score: bucket.score * multiplier,
      routes: [...bucket.routes].sort(),
      ranks: bucket.ranks,
    });
  }

  fused.sort((a, b) => (b.score === a.score ? a.id.localeCompare(b.id) : b.score - a.score));
  return fused.slice(0, limit);
}
