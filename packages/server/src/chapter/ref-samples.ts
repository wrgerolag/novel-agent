/**
 * L3 文风样本的「无档案」来源（作家视角 v2 · A 层）。
 *
 * 改造前 L3 样本只有一个来源：`archives.style.samples`，而档案要靠「档案抽取」这条
 * 分钟级到小时级、按字数计费的旁路任务产出。于是「不抽档案」= 仿写强度形同虚设，
 * 而作者的体感正是「必须先抽档案，模型才会参考那本书」。
 *
 * 这里把 L3 改成两条腿：
 * 1. 档案样本存在时**优先**用（它是模型挑过的，质量更高）；
 * 2. 不足的额度用参考书原文块补齐（`listRefStyleChunks` 均匀取样，零模型调用）。
 *
 * 三条口径：
 * - 取样是**按位置均匀**的，不是按本章剧情：L3 是声线锚点，同一批样本每章复用；
 * - 截断只切在句末，绝不从半个句子里起头（半个句子会教出半截话的节奏）；
 * - 多本书时**轮流取**，不让第一本书吃满全部额度——多声线是「重」档的本意。
 */
'use strict';

import { computeStyleMetrics } from '@novel/ai-engine';

/** 单条样本上限（≈540 token @k=1.7，5 条正好落在 sample 段 3% 预算附近）。 */
export const STYLE_SAMPLE_MAX_CHARS = 320;
/** 太短的块撑不起声线，直接跳过。 */
export const STYLE_SAMPLE_MIN_CHARS = 120;

const SENTENCE_END = /[。！？…；!?;\n]/u;
/** 句末标点后可能跟的收尾引号/括号，跟着一起切。 */
const TRAILING_MARKS = /[」』”’）)】》]/u;
const CHAPTER_HEADING = /^第[0-9０-９一二三四五六七八九十百千零两]+[章节回][^\n]{0,40}\n/u;

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/**
 * 把一块原文截成一条样本：优先切在句末，退而求其次切在上限处。
 * 返回 null = 这块不够长 / 只剩标点，不该当样本。
 */
export function shapeStyleSample(text: string, maxChars = STYLE_SAMPLE_MAX_CHARS): string | null {
  let body = normalizeWhitespace(text);
  // 块首有时正好是上一块的章标题行（切块不跨章，但章节正文首行可能带标题）
  body = body.replace(CHAPTER_HEADING, '').trim();
  if (body.length < STYLE_SAMPLE_MIN_CHARS) return null;
  if (body.length > maxChars) {
    // 从 60% 处开始找句末：太靠前会把样本切得过短，失去段落呼吸感
    const floor = Math.floor(maxChars * 0.6);
    let cut = -1;
    for (let index = floor; index < maxChars; index += 1) {
      if (SENTENCE_END.test(body[index] ?? '')) {
        cut = index + 1;
        while (cut < maxChars && TRAILING_MARKS.test(body[cut] ?? '')) cut += 1;
      }
    }
    body = body.slice(0, cut > 0 ? cut : maxChars).trim();
  }
  if (body.length < STYLE_SAMPLE_MIN_CHARS) return null;
  return body;
}

export interface StyleSampleCandidate {
  readonly refId: string;
  readonly chunkId: string;
  readonly body: string;
}

/**
 * 从候选块里挑出 `limit` 条样本（多本书轮流取，按 `chunkId` 与「同前缀」双重去重）。
 *
 * 返回的顺序即注入顺序，调用方不要再排序：换书顺序会改前缀哈希。
 */
export function buildStyleSamples(
  candidates: readonly StyleSampleCandidate[],
  input: { readonly limit: number; readonly maxChars?: number },
): string[] {
  if (input.limit <= 0) return [];
  const maxChars = input.maxChars ?? STYLE_SAMPLE_MAX_CHARS;
  const byRef = new Map<string, StyleSampleCandidate[]>();
  for (const candidate of candidates) {
    const list = byRef.get(candidate.refId);
    if (list === undefined) byRef.set(candidate.refId, [candidate]);
    else list.push(candidate);
  }
  const queues = [...byRef.values()];
  const picked: string[] = [];
  // 轮转：第 1 轮每本取第 1 块，第 2 轮每本取第 2 块……
  for (let round = 0; picked.length < input.limit; round += 1) {
    let advanced = false;
    for (const queue of queues) {
      if (picked.length >= input.limit) break;
      const candidate = queue[round];
      if (candidate === undefined) continue;
      advanced = true;
      const sample = shapeStyleSample(candidate.body, maxChars);
      if (sample === null) continue;
      // 相邻块有 80 字重叠：后一块的开头正是前一块的结尾。用「前 48 字是否已出现在
      // 已选样本里」判重，比整串比较便宜，又能抓住这种**不是全等**的重复。
      const key = sample.slice(0, 48);
      if (picked.some((existing) => existing.includes(key))) continue;
      picked.push(sample);
    }
    if (!advanced) break;
  }
  return picked;
}

// ── C2：L2/L3 冲突检测 ──────────────────────────────────────────────

/** 样本与写作指令的偏离容忍度：句长偏离超过 30% 就算「指令说 A、样本是 B」。 */
export const SAMPLE_DEVIATION_TOLERANCE = 0.3;

export type SampleConflictReason = 'negative_hit' | 'sentence_len';

export interface SampleConflict {
  readonly chunkId: string;
  readonly reason: SampleConflictReason;
  readonly detail: string;
}

export interface ConflictFilterInput {
  /** 作品的零容忍短语（L5 清单 + 风格预设专属禁词）。样本里出现就算冲突。 */
  readonly negativePhrases: readonly string[];
  /** 目标平均句长（作品档案的文风口径）；null = 没有基线，不判句长冲突。 */
  readonly targetAvgSentenceLen: number | null;
  /** 偏离阈值；缺省 0.3。 */
  readonly deviationTolerance?: number;
}

export interface ConflictFilterResult {
  /** 通过冲突检测的候选（顺序不变，仍按召回分值/书序）。 */
  readonly samples: readonly StyleSampleCandidate[];
  readonly conflicts: readonly SampleConflict[];
}

/**
 * 从档案/参考书里取文风目标句长（各本档案 style.avgSentenceLen 的均值）。
 * 没有任何档案给过该字段时返回 null——没有基线就不下判断。
 */
export function archiveSentenceLenTarget(
  archives: readonly { readonly style?: { readonly avgSentenceLen?: number | null } | null }[],
): number | null {
  const values = archives
    .map((archive) => archive.style?.avgSentenceLen)
    .filter((value): value is number => typeof value === 'number' && value > 0);
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * C2 冲突检测：把「与写作指令打架」的样本候选剔出注入队列。
 *
 * 两条判据（doc C2）：
 * 1. **负短语命中**——L5/零容忍清单禁止的表达出现在样本里，等于一边说「别这么写」
 *    一边把反例塞进上下文，模型会学着样本走；
 * 2. **句长偏离 >30%**——指令要求长句铺陈、样本全是短句快节奏（或反之），声线锚与
 *    指令互相抵消。目标取作品档案口径；没档案就不判（不凭空给分）。
 *
 * 判据只看候选块的前 1200 字（样本最多注入 320 字，评估整块是浪费）。
 */
export function filterConflictingSamples(
  candidates: readonly StyleSampleCandidate[],
  input: ConflictFilterInput,
): ConflictFilterResult {
  const tolerance = input.deviationTolerance ?? SAMPLE_DEVIATION_TOLERANCE;
  const phrases = input.negativePhrases.filter((phrase) => phrase.trim() !== '');
  const samples: StyleSampleCandidate[] = [];
  const conflicts: SampleConflict[] = [];
  for (const candidate of candidates) {
    const probe = candidate.body.slice(0, 1200);
    const hit = phrases.find((phrase) => probe.includes(phrase));
    if (hit !== undefined) {
      conflicts.push({
        chunkId: candidate.chunkId,
        reason: 'negative_hit',
        detail: `样本含禁用表达「${hit}」——指令说别这么写，注入样本等于教模型反着来`,
      });
      continue;
    }
    if (input.targetAvgSentenceLen !== null) {
      const metrics = computeStyleMetrics(probe).metrics;
      const deviation =
        input.targetAvgSentenceLen === 0
          ? 0
          : Math.abs(metrics.avgSentenceLen - input.targetAvgSentenceLen) / input.targetAvgSentenceLen;
      if (deviation > tolerance) {
        conflicts.push({
          chunkId: candidate.chunkId,
          reason: 'sentence_len',
          detail: `样本平均句长 ${metrics.avgSentenceLen.toFixed(1)} 字，作品口径 ${input.targetAvgSentenceLen.toFixed(1)} 字，偏离 ${(deviation * 100).toFixed(0)}%`,
        });
        continue;
      }
    }
    samples.push(candidate);
  }
  return { samples, conflicts };
}
