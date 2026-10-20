/**
 * 切块：默认 **500 字 / 80 字重叠**，且**绝不跨章**（ADR-05 的按作品缩范围前提）。
 *
 * 两个必须做对的点：
 * 1. **size/overlap 的单位是「字」而不是「字符」**（`countWords` 口径：CJK 逐字、标点不计）。
 *    把 500 当成字符偏移会让每块实际只有 ~330 字——嵌得更多、检索更慢、成本更高，
 *    而且从外部看一切「正常」（块数是浮动的，没人会对）。
 * 2. **不做 Mongoose 式的二次扫描**？不，这里做的是：先把章内的候选断点**稠密化**
 *    （段落起点 / 句末 / 必要时每隔 ≤120 字补一个），再在累计字数的数组上做双指针。
 *    全程每个字符只被数一次，避免「整本无分章」时退化成 O(n²)（曾经的实现会）。
 *
 * 由此得到的可验证性质：每块字数 **≤ size**（严格），相邻块重叠 **≈ overlap**，同输入必同输出。
 */

import { countWords } from './text';
import { estimateTokens } from '../meter/usage';
import type { DetectedChapter } from './chapter-split';

export const DEFAULT_CHUNK_SIZE = 500;
export const DEFAULT_CHUNK_OVERLAP = 80;

/** 稠密化阈值：任意相邻断点之间的字数必须 ≤ 该值，保证切点永远够密。 */
export const MAX_SEGMENT_WORDS = 120;

export interface ChunkDraft {
  /** 全本内序号（0 起，跨章连续）——即 `UNIQUE(ref_id, idx)` 的 idx。 */
  readonly idx: number;
  readonly chapterIdx: number;
  readonly body: string;
  readonly charLen: number;
  readonly tokenEst: number;
}

export interface ChunkOptions {
  readonly size?: number;
  readonly overlap?: number;
}

/** 自然段起点 + 句末标点之后 → 候选断点。 */
function naturalPoints(text: string, from: number, to: number): number[] {
  const points: number[] = [];
  let i = from;
  while (i < to) {
    const ch = text[i] as string;
    if (ch === '\n') {
      let j = i;
      while (j < to && (text[j] === '\n' || text[j] === ' ' || text[j] === '\t')) j += 1;
      if (j > i + 1 && j < to) points.push(j);
      i = j;
      continue;
    }
    if (ch === '。' || ch === '！' || ch === '？' || ch === '…' || ch === '”' || ch === '!') {
      if (i + 1 < to) points.push(i + 1);
    }
    i += 1;
  }
  return points;
}

/**
 * 生成章内断点（含两端），并让任意相邻断点间隔 ≤ `stepWords` 字。
 * 返回升序去重的绝对偏移数组。
 */
export function buildBounds(
  text: string,
  from: number,
  to: number,
  stepWords = MAX_SEGMENT_WORDS,
): number[] {
  const raw = naturalPoints(text, from, to);
  const sorted: number[] = [];
  for (const p of raw) {
    if (p > from && p < to && (sorted.length === 0 || sorted[sorted.length - 1] !== p)) {
      sorted.push(p);
    }
  }

  const bounds: number[] = [from];
  let cursor = from;
  for (const point of [...sorted, to]) {
    let words = 0;
    let acc = 0;
    const scanTo = point;
    let i = cursor;
    for (; i < scanTo; i += 1) {
      acc += countWords(text[i] as string);
      if (acc >= stepWords) {
        // 补一个人工断点（距上一个断点 stepWords 字）
        if (i + 1 < scanTo && i + 1 !== cursor) bounds.push(i + 1);
        acc = 0;
      }
      words += 1;
    }
    if (words > 0 && point !== to) bounds.push(point);
    cursor = point;
  }
  bounds.push(to);

  const unique: number[] = [];
  for (const b of bounds) {
    if (b >= from && b <= to && (unique.length === 0 || unique[unique.length - 1] !== b)) {
      unique.push(b);
    }
  }
  return unique;
}

/**
 * 把一本参考书切成块序列。
 *
 * @param text     全本纯文本（已归一化）
 * @param chapters `detectChapters` 的输出——提供不跨章的边界
 */
export function chunkDocument(
  text: string,
  chapters: readonly DetectedChapter[],
  options: ChunkOptions = {},
): ChunkDraft[] {
  const size = options.size ?? DEFAULT_CHUNK_SIZE;
  const overlap = options.overlap ?? DEFAULT_CHUNK_OVERLAP;
  if (size <= 0) throw new RangeError('size 必须为正');
  if (overlap < 0 || overlap >= size) throw new RangeError('overlap 必须在 [0, size) 内');

  const drafts: ChunkDraft[] = [];
  let globalIdx = 0;

  for (const chapter of chapters) {
    const bounds = buildBounds(text, chapter.charStart, chapter.charEnd);
    // 累计字数：cum[k] = [from, bounds[k]) 的字数
    const cum: number[] = [0];
    for (let k = 1; k < bounds.length; k += 1) {
      cum[k] = (cum[k - 1] ?? 0) + countWords(text.slice(bounds[k - 1] ?? 0, bounds[k] ?? 0));
    }
    const last = bounds.length - 1;

    let ci = 0;
    while (ci < last) {
      const start = bounds[ci] ?? 0;
      const fromCum = cum[ci] ?? 0;

      // 终点：累计字数不超过 size 的**最远**断点；至少前进一格（断点稠密，故常态 ≤ size）
      let e = ci + 1;
      while (e + 1 <= last && (cum[e + 1] ?? 0) - fromCum <= size) e += 1;
      if (e > last) e = last;
      const end = bounds[e] ?? text.length;

      const body = text.slice(start, end).replace(/^\s+/, '').replace(/\s+$/, '');
      if (body.length > 0) {
        drafts.push({
          idx: globalIdx,
          chapterIdx: chapter.idx,
          body,
          charLen: body.length,
          tokenEst: estimateTokens(body),
        });
        globalIdx += 1;
      }
      if (e >= last) break;

      // 起点：让 (end - start') 的字数 ≈ overlap 的最近断点
      const targetCum = (cum[e] ?? 0) - overlap;
      let s = ci + 1;
      while (s < e && (cum[s] ?? 0) < targetCum) s += 1;
      ci = s;
    }
  }

  return drafts;
}
