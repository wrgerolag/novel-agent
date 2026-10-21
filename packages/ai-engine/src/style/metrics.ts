/**
 * 文风基础指标（S1-AI-07 / PRD 8.5）。
 *
 * 口径必须与 `ops/fixtures-style.ts` 的独立实现逐条一致（黄金值 4 位小数）：
 * - 切句：按 `。！？!?…` 与换行；句长只数 CJK 字（不含标点）；
 * - 句长 CV：总体标准差 / 均值（除以 n，不是 n-1）；
 * - 对话占比：`“...”` / `「...」` 内 CJK 字数 ÷ 全文 CJK 字数；
 * - 4-gram 重复率：只留 CJK 后 `1 - unique4/total4`；
 * - 清单命中数：给定短语的非重叠子串出现次数。
 *
 * 这些指标是文风护栏，不是 AI 内容检测器（burstiness 单指标实测很弱）。
 */
'use strict';

export const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
const CJK_ONE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const SENTENCE_STOPS = new Set(['。', '！', '？', '!', '?', '…']);

export interface StyleMetrics {
  readonly charCount: number;
  readonly sentenceCount: number;
  readonly avgSentenceLen: number;
  readonly sentenceCv: number;
  readonly dialogueRatio: number;
  readonly gram4Repeat: number;
  readonly negativeHits: number;
}

export interface NegativeHit {
  readonly phrase: string;
  readonly count: number;
  readonly spans: readonly (readonly [number, number])[];
}

export interface StyleReport {
  readonly metrics: StyleMetrics;
  readonly hits: readonly NegativeHit[];
  readonly negativeHitPhrases: readonly string[];
}

export interface StyleCheckOptions {
  readonly negativePhrases?: readonly string[];
}

export function countCjk(text: string): number {
  return text.match(CJK_PATTERN)?.length ?? 0;
}

export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let current = '';
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed !== '' && CJK_ONE.test(trimmed)) sentences.push(trimmed);
    current = '';
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '\n') {
      flush();
      continue;
    }
    current += ch;
    if (SENTENCE_STOPS.has(ch)) {
      const next = text[i + 1];
      // 句末标点后的收尾引号属于本句，不能丢掉（否则“你来了？”会被切成两段）
      if (next === '”' || next === '」' || next === '’' || next === '』') {
        current += next;
        i += 1;
      }
      flush();
    }
  }
  flush();
  return sentences;
}

function countDialogueChars(text: string): number {
  let count = 0;
  for (const match of text.matchAll(/“([^”]*)”|「([^」]*)」/gu)) {
    count += countCjk(match[1] ?? match[2] ?? '');
  }
  return count;
}

function gram4Repeat(text: string): number {
  const cjk = text.match(CJK_PATTERN)?.join('') ?? '';
  const total = Math.max(0, cjk.length - 3);
  if (total === 0) return 0;
  const unique = new Set<string>();
  for (let i = 0; i + 4 <= cjk.length; i += 1) unique.add(cjk.slice(i, i + 4));
  return 1 - unique.size / total;
}

export function findNegativeHits(text: string, phrases: readonly string[]): NegativeHit[] {
  const hits: NegativeHit[] = [];
  for (const phrase of phrases) {
    if (phrase === '') continue;
    const spans: [number, number][] = [];
    let cursor = 0;
    while (true) {
      const found = text.indexOf(phrase, cursor);
      if (found < 0) break;
      spans.push([found, found + phrase.length]);
      cursor = found + phrase.length;
    }
    if (spans.length > 0) hits.push({ phrase, count: spans.length, spans });
  }
  return hits;
}

/** 计算全部指标；负向清单短语可空。 */
export function computeStyleMetrics(
  text: string,
  options: StyleCheckOptions = {},
): StyleReport {
  const sentences = splitSentences(text);
  const lengths = sentences.map((sentence) => countCjk(sentence)).filter((length) => length > 0);
  const sentenceCount = lengths.length;
  const charCount = countCjk(text);
  const avgSentenceLen =
    sentenceCount === 0 ? 0 : lengths.reduce((sum, length) => sum + length, 0) / sentenceCount;
  const variance =
    sentenceCount === 0
      ? 0
      : lengths.reduce((sum, length) => sum + (length - avgSentenceLen) ** 2, 0) / sentenceCount;
  const sentenceCv = avgSentenceLen === 0 ? 0 : Math.sqrt(variance) / avgSentenceLen;
  const dialogueRatio = charCount === 0 ? 0 : countDialogueChars(text) / charCount;

  const hits = findNegativeHits(text, options.negativePhrases ?? []);
  const negativeHits = hits.reduce((sum, hit) => sum + hit.count, 0);

  return {
    metrics: {
      charCount,
      sentenceCount,
      avgSentenceLen,
      sentenceCv,
      dialogueRatio,
      gram4Repeat: gram4Repeat(text),
      negativeHits,
    },
    hits,
    negativeHitPhrases: hits.map((hit) => hit.phrase),
  };
}

export class StyleChecker {
  report(text: string, options: StyleCheckOptions = {}): StyleReport {
    return computeStyleMetrics(text, options);
  }
}

/** 四舍五入到 4 位；测试/报告展示用（比较时双方都走这个函数）。 */
export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
