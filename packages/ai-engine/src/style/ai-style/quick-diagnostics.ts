/**
 * 免校准的「机械节奏」只读诊断。
 *
 * 为什么需要它：FR-23 的 18 维风险分依赖人类语料基线
 * （`data/style/calibration-v1.json`，需 300+ 标注样本），没有校准文件时
 * `runAiStyleCheck` 直接 skipped，作者反馈「一眼看出是 AI」时得不到任何读数。
 * 而且 `avg_sentence_len` 那个特征是 direction=neutral、只进 voiceDrift，
 * 就算有校准，「通篇短句」也不会拉高风险分。
 *
 * 这里只做确定性统计，不调用模型、不判 authorship、不拦截生成、不改正文：
 * 短句占比 / 最长连续同长句 / 句长 CV / 常见套语命中，给出可读提示，
 * 用来验证「提示词改了之后，短句是不是真的少了」。
 *
 * 边界：绝对阈值只用于「提示」，不用于判罚或打分；题材差异仍由带校准的
 * FR-23 基线负责。本模块的输出永远不写进章节状态。
 */
'use strict';

import { computeStyleMetrics, countCjk, splitSentences } from '../metrics';
import { AI_STYLE_LEXICON } from './lexicon';

/** 短句阈值：CJK 字。12 字以内基本就是一句一个动作的碎片句。 */
export const SHORT_SENTENCE_CHARS = 12;
/** 连续同长句的判定带宽：相邻句长差 ≤2 视为「同一个长度区间」。 */
export const SAME_LEN_BAND = 2;

export interface QuickStyleSignals {
  readonly charCount: number;
  readonly sentenceCount: number;
  readonly avgSentenceLen: number;
  readonly sentenceCv: number;
  /** ≤ SHORT_SENTENCE_CHARS 的句子占比（0–1）。 */
  readonly shortSentenceRate: number;
  /** 最长一段「连续长度接近」的句子数。 */
  readonly maxSameLenRun: number;
  /** 常见过渡/套语/抽象情绪词命中次数（非重叠子串计）。 */
  readonly clicheHits: number;
  /** 只给作者读的提示，不参与任何状态判定。 */
  readonly flags: readonly string[];
}

const CLICHE_PHRASES: readonly string[] = [
  ...AI_STYLE_LEXICON.transitions,
  ...AI_STYLE_LEXICON.summaryEndings,
  ...AI_STYLE_LEXICON.abstractEmotions,
];

function countPhraseHits(text: string, phrases: readonly string[]): number {
  let hits = 0;
  for (const phrase of phrases) {
    if (phrase === '') continue;
    // 非重叠计数：命中后把该处替换掉，避免同一短语被重复统计。
    let rest = text;
    let at = rest.indexOf(phrase);
    while (at !== -1) {
      hits += 1;
      rest = rest.slice(at + phrase.length);
      at = rest.indexOf(phrase);
    }
  }
  return hits;
}

export function quickStyleSignals(text: string): QuickStyleSignals {
  const sentences = splitSentences(text);
  const lengths = sentences.map((sentence) => countCjk(sentence)).filter((length) => length > 0);
  const sentenceCount = lengths.length;
  const metrics = computeStyleMetrics(text);
  const shortCount = lengths.filter((length) => length <= SHORT_SENTENCE_CHARS).length;
  const shortSentenceRate = sentenceCount === 0 ? 0 : shortCount / sentenceCount;

  let maxSameLenRun = 0;
  let run = 0;
  let previous: number | null = null;
  for (const length of lengths) {
    run = previous !== null && Math.abs(length - previous) <= SAME_LEN_BAND ? run + 1 : 1;
    if (run > maxSameLenRun) maxSameLenRun = run;
    previous = length;
  }

  const clicheHits = countPhraseHits(text, CLICHE_PHRASES);
  const flags: string[] = [];
  if (sentenceCount > 0 && shortSentenceRate >= 0.6) {
    flags.push(
      `约 ${String(Math.round(shortSentenceRate * 100))}% 的句子在 ${String(SHORT_SENTENCE_CHARS)} 字以内，短句密度偏高；铺陈、心理与景物处可补能承住气息的长句。`,
    );
  }
  if (maxSameLenRun >= 6) {
    flags.push(`出现连续 ${String(maxSameLenRun)} 句长度接近，节奏偏齐整；让句长随场景起伏。`);
  }
  if (clicheHits >= 6) {
    flags.push(`命中 ${String(clicheHits)} 处常见过渡/套语/抽象情绪词，可换成本场景专属的细节。`);
  }
  if (sentenceCount < 20) {
    flags.push('正文太短，本次读数只作参考。');
  }

  return {
    charCount: metrics.metrics.charCount,
    sentenceCount,
    avgSentenceLen: metrics.metrics.avgSentenceLen,
    sentenceCv: metrics.metrics.sentenceCv,
    shortSentenceRate,
    maxSameLenRun,
    clicheHits,
    flags,
  };
}
