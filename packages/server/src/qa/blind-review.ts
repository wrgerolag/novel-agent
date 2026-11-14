/**
 * 盲评（S-04）：PRD 唯一的验收口径终于有工具。
 *
 * 分工：
 * - 本文件只做纯计算（配对规划、Wilson 区间、重测 κ、与 aiStyle 分的秩相关）；
 * - 取样（读章节/版本/正文）与落库在 `chapter/runtime.ts`；
 * - 界面只拿到「左边一段、右边一段」，**永远不知道哪边是 AI**。
 *
 * 为什么 Wilson 下限当主指标：n=100 时 60% 的点估计对应的区间下限只有 ~50%，
 * 点估计会随样本波动「看起来达标」。PRD 写的是「点估计 ≥60% 且 Wilson 下限 ≥50%」，
 * 两个数必须一起看。
 */
'use strict';

import type { QaRatingRecord } from '@novel/storage';

/** 一对样本两侧的最少字数：太短的段落分不出文风，评了也是噪声。 */
export const BLIND_PAIR_MIN_CHARS = 500;

/** PRD 验收线（`docs/PRD` 的真人感口径）。 */
export const BLIND_TARGETS = {
  n: 100,
  point: 0.6,
  wilsonLower: 0.5,
  kappa: 0.6,
} as const;

const Z_95 = 1.96;

export interface BlindPairCandidate {
  readonly chapterId: string;
  readonly chapterNo: number;
  readonly ai: { readonly versionId: string; readonly body: string };
  readonly human: { readonly versionId: string; readonly body: string };
}

export interface BlindPair {
  readonly pairId: string;
  readonly chapterNo: number;
  readonly leftRef: string;
  readonly rightRef: string;
  readonly leftText: string;
  readonly rightText: string;
  readonly leftChars: number;
  readonly rightChars: number;
}

function hashText(text: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

function countChars(text: string): number {
  return Array.from(text.replace(/\s/gu, '')).length;
}

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const current = copy[index] as T;
    copy[index] = copy[swap] as T;
    copy[swap] = current;
  }
  return copy;
}

/**
 * 规划一次评分要看的配对。
 *
 * 顺序用 `seed`（作品 id）打乱后固定：作者看到的是「随机章节顺序」，
 * 但刷新页面拿到的是同一批、同一左右——否则同一条评分会在两次访问间指向不同的判断。
 * 左右也由 pairId 的哈希决定，不按「AI 永远在左」摆。
 */
export function planBlindPairs(
  candidates: readonly BlindPairCandidate[],
  options: { readonly workId: string; readonly limit?: number; readonly offset?: number },
): { readonly pairs: readonly BlindPair[]; readonly total: number; readonly skippedShort: number } {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  const usable = candidates.filter(
    (candidate) =>
      countChars(candidate.ai.body) >= BLIND_PAIR_MIN_CHARS &&
      countChars(candidate.human.body) >= BLIND_PAIR_MIN_CHARS &&
      candidate.ai.versionId !== candidate.human.versionId,
  );
  const skippedShort = candidates.length - usable.length;
  const ordered = shuffle(usable, hashText(options.workId));
  const slice = ordered.slice(offset, offset + limit);
  const pairs = slice.map((candidate): BlindPair => {
    const pairId = `${candidate.chapterId}:${candidate.ai.versionId}:${candidate.human.versionId}`;
    const humanLeft = hashText(pairId) % 2 === 0;
    const left = humanLeft
      ? { versionId: candidate.human.versionId, body: candidate.human.body }
      : { versionId: candidate.ai.versionId, body: candidate.ai.body };
    const right = humanLeft
      ? { versionId: candidate.ai.versionId, body: candidate.ai.body }
      : { versionId: candidate.human.versionId, body: candidate.human.body };
    return {
      pairId,
      chapterNo: candidate.chapterNo,
      leftRef: `v:${left.versionId}`,
      rightRef: `v:${right.versionId}`,
      leftText: left.body,
      rightText: right.body,
      leftChars: countChars(left.body),
      rightChars: countChars(right.body),
    };
  });
  return { pairs, total: usable.length, skippedShort };
}

/** 从 ref 里取版本 id（`v:<uuid>`）；不是版本引用时返回 null。 */
export function versionIdFromRef(ref: string): string | null {
  return ref.startsWith('v:') ? ref.slice(2) : null;
}

/** Wilson 95% 置信区间的下限（与 `eval/src/stats.ts` 同一公式，见文件头）。 */
export function wilsonLowerBound(successes: number, n: number, z: number = Z_95): number {
  if (n <= 0) return 0;
  const p = Math.min(Math.max(successes / n, 0), 1);
  const denominator = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.max(0, (center - margin) / denominator);
}

type Outcome = 'human' | 'ai' | 'tie';

function outcomeOf(rating: QaRatingRecord): Outcome | null {
  if (rating.winner === 'tie') return 'tie';
  const picked = rating.winner === 'left' ? rating.leftLabel : rating.rightLabel;
  if (picked === 'human') return 'human';
  if (picked === 'ai') return 'ai';
  return null;
}

function aiScoreOf(rating: QaRatingRecord): number | null {
  if (rating.leftLabel === 'ai') return rating.leftScore;
  if (rating.rightLabel === 'ai') return rating.rightScore;
  return null;
}

/** Cohen's κ（三分类）：同一批配对隔天再判一次，衡量「作者自己是否稳定」。 */
export function cohenKappa(rounds: readonly (readonly [Outcome, Outcome])[]): number | null {
  if (rounds.length < 10) return null;
  const categories: readonly Outcome[] = ['human', 'ai', 'tie'];
  const matrix = new Map<string, number>();
  for (const [first, second] of rounds) {
    const key = `${first}|${second}`;
    matrix.set(key, (matrix.get(key) ?? 0) + 1);
  }
  const total = rounds.length;
  let observed = 0;
  for (const [first, second] of rounds) {
    if (first === second) observed += 1;
  }
  const po = observed / total;
  const firstCounts = new Map<Outcome, number>();
  const secondCounts = new Map<Outcome, number>();
  for (const [first, second] of rounds) {
    firstCounts.set(first, (firstCounts.get(first) ?? 0) + 1);
    secondCounts.set(second, (secondCounts.get(second) ?? 0) + 1);
  }
  let pe = 0;
  for (const category of categories) {
    pe += ((firstCounts.get(category) ?? 0) / total) * ((secondCounts.get(category) ?? 0) / total);
  }
  if (pe >= 1) return 1;
  return Math.round(((po - pe) / (1 - pe)) * 1000) / 1000;
}

/** 平均秩（并列取均值），Spearman 需要。 */
function ranks(values: readonly number[]): number[] {
  const indexed = values.map((value, index) => ({ value, index }));
  indexed.sort((left, right) => left.value - right.value);
  const out = new Array<number>(values.length).fill(0);
  let cursor = 0;
  while (cursor < indexed.length) {
    let end = cursor;
    while (
      end + 1 < indexed.length &&
      (indexed[end + 1]?.value ?? Number.NaN) === (indexed[cursor]?.value ?? Number.NaN)
    ) {
      end += 1;
    }
    const rank = (cursor + end) / 2 + 1;
    for (let index = cursor; index <= end; index += 1) {
      const item = indexed[index];
      if (item !== undefined) out[item.index] = rank;
    }
    cursor = end + 1;
  }
  return out;
}

function pearson(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const meanX = xs.reduce((sum, value) => sum + value, 0) / n;
  const meanY = ys.reduce((sum, value) => sum + value, 0) / n;
  let numerator = 0;
  let denomX = 0;
  let denomY = 0;
  for (let index = 0; index < n; index += 1) {
    const dx = (xs[index] ?? 0) - meanX;
    const dy = (ys[index] ?? 0) - meanY;
    numerator += dx * dy;
    denomX += dx * dx;
    denomY += dy * dy;
  }
  if (denomX === 0 || denomY === 0) return 0;
  return numerator / Math.sqrt(denomX * denomY);
}

export interface BlindReviewReport {
  readonly n: number;
  readonly humanWins: number;
  readonly aiWins: number;
  readonly ties: number;
  /** (humanWins + 0.5×ties) / n。 */
  readonly point: number;
  readonly wilsonLower: number;
  /** 重测一致性；同批配对评过两次且样本 ≥10 才有值。 */
  readonly kappa: number | null;
  readonly retestPairs: number;
  /** AI 稿的 aiStyle 分 vs「它是否被判不如人」的秩相关；≥8 条有分才给。 */
  readonly aiScoreCorrelation: number | null;
  readonly scoredRatings: number;
  readonly byConfidence: readonly { readonly confidence: string; readonly n: number; readonly humanRate: number }[];
  readonly targets: typeof BLIND_TARGETS;
  readonly passes: {
    readonly n: boolean;
    readonly point: boolean;
    readonly wilsonLower: boolean;
    readonly kappa: boolean | null;
  };
  /** 能直接念给作者看的一句结论。 */
  readonly verdict: string;
}

/** 汇总评分。`labels` 缺失的评分（老数据/样本被删）不计入 n，但会计入 ignored。 */
export function summarizeBlindReview(
  ratings: readonly QaRatingRecord[],
): BlindReviewReport & { readonly ignored: number } {
  const usable = ratings
    .map((rating) => ({ rating, outcome: outcomeOf(rating) }))
    .filter((item): item is { rating: QaRatingRecord; outcome: Outcome } => item.outcome !== null);
  const ignored = ratings.length - usable.length;
  const n = usable.length;
  const humanWins = usable.filter((item) => item.outcome === 'human').length;
  const aiWins = usable.filter((item) => item.outcome === 'ai').length;
  const ties = usable.filter((item) => item.outcome === 'tie').length;
  const point = n === 0 ? 0 : (humanWins + 0.5 * ties) / n;
  const wilsonLower = wilsonLowerBound(humanWins, n);

  // 重测：同一 pair 的两次评分算一轮。取最早与最晚两条，避免把「改主意重评」
  // 当成新的独立样本。
  const byPair = new Map<string, Outcome[]>();
  for (const item of usable) {
    const bucket = byPair.get(item.rating.pairId) ?? [];
    bucket.push(item.outcome);
    byPair.set(item.rating.pairId, bucket);
  }
  const rounds: (readonly [Outcome, Outcome])[] = [];
  for (const outcomes of byPair.values()) {
    if (outcomes.length < 2) continue;
    const first = outcomes[0];
    const last = outcomes[outcomes.length - 1];
    if (first !== undefined && last !== undefined) rounds.push([first, last]);
  }
  const kappa = cohenKappa(rounds);

  // AI 分与「被判不如人」的相关：分数越高越容易被认成 AI，期望为负相关。
  const scored = usable
    .map((item) => ({ score: aiScoreOf(item.rating), outcome: item.outcome }))
    .filter((item): item is { score: number; outcome: Outcome } => item.score !== null && Number.isFinite(item.score));
  const aiScoreCorrelation =
    scored.length < 8
      ? null
      : Math.round(
          pearson(
            ranks(scored.map((item) => item.score)),
            ranks(scored.map((item) => (item.outcome === 'ai' ? 1 : item.outcome === 'tie' ? 0.5 : 0))),
          ) * 1000,
        ) / 1000;

  const confidenceLevels = ['high', 'medium', 'low'] as const;
  const byConfidence = confidenceLevels.map((level) => {
    const bucket = usable.filter((item) => item.rating.confidence === level);
    const wins = bucket.filter((item) => item.outcome === 'human').length;
    return {
      confidence: level,
      n: bucket.length,
      humanRate: bucket.length === 0 ? 0 : Math.round((wins / bucket.length) * 1000) / 1000,
    };
  });

  const passes = {
    n: n >= BLIND_TARGETS.n,
    point: point >= BLIND_TARGETS.point,
    wilsonLower: wilsonLower >= BLIND_TARGETS.wilsonLower,
    kappa: kappa === null ? null : kappa >= BLIND_TARGETS.kappa,
  };
  const verdict =
    n < BLIND_TARGETS.n
      ? `样本还不够：n=${String(n)}，目标 ${String(BLIND_TARGETS.n)}。先把配对评完再读结论。`
      : passes.point && passes.wilsonLower
        ? `达标：真人感 ${(point * 100).toFixed(1)}%，Wilson 下限 ${(wilsonLower * 100).toFixed(1)}%。`
        : `未达标：真人感 ${(point * 100).toFixed(1)}%（目标 60%），Wilson 下限 ${(wilsonLower * 100).toFixed(1)}%（目标 50%）。`;

  return {
    n,
    humanWins,
    aiWins,
    ties,
    point: Math.round(point * 1000) / 1000,
    wilsonLower: Math.round(wilsonLower * 1000) / 1000,
    kappa,
    retestPairs: rounds.length,
    aiScoreCorrelation,
    scoredRatings: scored.length,
    byConfidence,
    targets: BLIND_TARGETS,
    passes,
    verdict,
    ignored,
  };
}
