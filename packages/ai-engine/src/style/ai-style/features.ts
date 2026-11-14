/**
 * AI 文风特征 v1（S3-AI-01；ADR-23）。
 *
 * 只做确定性统计，不调用外部检测器；现有 `computeStyleMetrics` 口径原样复用，
 * 新特征只增加画像维度，不改变黄金值口径。
 */
'use strict';

import { AI_STYLE_FEATURE_VERSION, AI_STYLE_LEXICON_VERSION } from './types';
import type { AiStyleFeatureSpec, AiStyleRawFeatures } from './types';
import { AI_STYLE_LEXICON } from './lexicon';
import { computeStyleMetrics, countCjk } from '../metrics';
import { dialogueVoiceSeparation } from '../voice';

const CJK_ONE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const QUOTE = /“([^”]*)”|「([^」]*)」/gu;
const DIALOGUE_SPLIT = /(?<=[。！？!?…])/u;

let segmenter: Intl.Segmenter | null = null;
function getSegmenter(): Intl.Segmenter {
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' });
  return segmenter;
}

export const AI_STYLE_FEATURE_SPECS = [
  { id: 'sentence_cv', label: '句长变异系数', dimension: 'rhythm', direction: 'low' },
  { id: 'sentence_entropy', label: '句长分布熵', dimension: 'rhythm', direction: 'low' },
  { id: 'same_len_run', label: '连续同长句', dimension: 'rhythm', direction: 'high' },
  { id: 'paragraph_cv', label: '段落长度变异', dimension: 'rhythm', direction: 'low' },
  { id: 'avg_sentence_len', label: '平均句长', dimension: 'rhythm', direction: 'neutral' },
  { id: 'ttr', label: '词汇类型比', dimension: 'lexicon', direction: 'low' },
  { id: 'hapax_ratio', label: '低频词占比', dimension: 'lexicon', direction: 'low' },
  { id: 'function_word_share', label: '功能词占比', dimension: 'lexicon', direction: 'neutral' },
  { id: 'transition_density', label: '过渡词密度', dimension: 'lexicon', direction: 'high' },
  { id: 'abstract_emotion_density', label: '抽象情绪密度', dimension: 'lexicon', direction: 'high' },
  { id: 'negative_density', label: '负面清单密度', dimension: 'lexicon', direction: 'high' },
  { id: 'gram4_repeat', label: '4-gram 重复率', dimension: 'lexicon', direction: 'high' },
  { id: 'summary_ending_rate', label: '段尾总结率', dimension: 'structure', direction: 'high' },
  { id: 'dialogue_full_sentence_rate', label: '完整长对话率', dimension: 'structure', direction: 'high' },
  { id: 'dialogue_ratio', label: '对话占比', dimension: 'narrative', direction: 'neutral' },
  { id: 'dialogue_tag_diversity', label: '对话标签多样性', dimension: 'narrative', direction: 'low' },
  { id: 'sensory_nonvisual_share', label: '非视觉感官占比', dimension: 'narrative', direction: 'low' },
  { id: 'model_fingerprint_density', label: '模型指纹密度', dimension: 'fingerprint', direction: 'high' },
  // ── D8 度量分轨（2026-11-09，只增不改；旧字段与黄金值口径不变） ──
  /** 叙述句（引号外）句长 CV：节奏判据真正该看的那条。 */
  { id: 'narrative_sentence_cv', label: '叙述句长变异', dimension: 'rhythm', direction: 'low' },
  /** 对话句（引号内）句长 CV：只说「对话是否过于齐整」，不混进节奏分。 */
  { id: 'dialogue_sentence_cv', label: '对话句长变异', dimension: 'narrative', direction: 'low' },
  // ── D4 角色声音（2026-11-11）：需要人物名才能算，没有名单时不出值 ──
  /** 两两人物台词的分布距离；低 = 谁说的读者分不出。 */
  { id: 'dialogue_voice_separation', label: '角色声音区分度', dimension: 'narrative', direction: 'low' },
] as const satisfies readonly AiStyleFeatureSpec[];

export interface AiStyleFeatureOptions {
  readonly negativePhrases?: readonly string[];
  readonly modelPhrases?: readonly string[];
  /**
   * 主要人物名（D4）：给了才算 `dialogue_voice_separation`。
   * 没给不算 0——「没名单」与「声音扁平」是两件事，混起来会凭空判罚。
   */
  readonly characterNames?: readonly string[];
}

interface ParagraphSpan {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export function splitParagraphs(text: string): ParagraphSpan[] {
  const lines = text.split(/\r?\n/);
  const out: ParagraphSpan[] = [];
  let buffer: string[] = [];
  let start = 0;
  let cursor = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') {
      if (buffer.length > 0) {
        const paragraph = buffer.join('\n');
        out.push({ text: paragraph, start, end: start + paragraph.length });
      }
      buffer = [];
      cursor += line.length + 1;
      start = cursor;
      continue;
    }
    if (buffer.length === 0) start = cursor;
    buffer.push(trimmed);
    cursor += line.length + 1;
  }
  if (buffer.length > 0) {
    const paragraph = buffer.join('\n');
    out.push({ text: paragraph, start, end: start + paragraph.length });
  }
  return out.filter((item) => CJK_ONE.test(item.text));
}

function countPhrases(text: string, phrases: readonly string[]): number {
  let total = 0;
  for (const phrase of phrases) {
    if (phrase === '') continue;
    let cursor = 0;
    while (true) {
      const found = text.indexOf(phrase, cursor);
      if (found < 0) break;
      total += 1;
      cursor = found + phrase.length;
    }
  }
  return total;
}

function densityPer1000(count: number, chars: number): number {
  return chars === 0 ? 0 : (count / chars) * 1000;
}

function cv(values: readonly number[]): number | undefined {
  if (values.length < 2) return undefined;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  if (mean === 0) return undefined;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

function normalizedSentenceEntropy(lengths: readonly number[]): number | undefined {
  if (lengths.length < 3) return undefined;
  const bins = [0, 0, 0, 0, 0];
  for (const length of lengths) {
    if (length <= 5) bins[0] = (bins[0] ?? 0) + 1;
    else if (length <= 10) bins[1] = (bins[1] ?? 0) + 1;
    else if (length <= 16) bins[2] = (bins[2] ?? 0) + 1;
    else if (length <= 24) bins[3] = (bins[3] ?? 0) + 1;
    else bins[4] = (bins[4] ?? 0) + 1;
  }
  let entropy = 0;
  for (const count of bins) {
    const p = count / lengths.length;
    if (p > 0) entropy -= p * Math.log2(p);
  }
  return entropy / Math.log2(5);
}

function maxSimilarRun(lengths: readonly number[]): number | undefined {
  if (lengths.length < 3) return undefined;
  let run = 1;
  let max = 1;
  for (let index = 1; index < lengths.length; index += 1) {
    const previous = lengths[index - 1] as number;
    const current = lengths[index] as number;
    if (Math.abs(current - previous) <= 2) {
      run += 1;
      max = Math.max(max, run);
    } else {
      run = 1;
    }
  }
  return max;
}

function lexicalStats(text: string): { ttr: number | undefined; hapaxRatio: number | undefined; functionWordShare: number | undefined } {
  const tokens = [...getSegmenter().segment(text)]
    .map((part) => part.segment)
    .filter((token) => CJK_ONE.test(token));
  if (tokens.length < 8) return { ttr: undefined, hapaxRatio: undefined, functionWordShare: undefined };
  const counts = new Map<string, number>();
  let functionCount = 0;
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
    if ((AI_STYLE_LEXICON.functionWords as readonly string[]).includes(token)) functionCount += 1;
  }
  let hapax = 0;
  for (const count of counts.values()) if (count === 1) hapax += 1;
  return {
    ttr: counts.size / tokens.length,
    hapaxRatio: hapax / counts.size,
    functionWordShare: functionCount / tokens.length,
  };
}

function dialogueStats(text: string): { fullRate: number | undefined; tagDiversity: number | undefined } {
  const blocks = [...text.matchAll(QUOTE)].map((match) => match[1] ?? match[2] ?? '');
  if (blocks.length === 0) return { fullRate: undefined, tagDiversity: undefined };
  const dialogueSentences: string[] = [];
  for (const block of blocks) {
    for (const sentence of block.split(DIALOGUE_SPLIT)) {
      const trimmed = sentence.trim();
      if (trimmed !== '' && countCjk(trimmed) > 0) dialogueSentences.push(trimmed);
    }
  }
  const fullLong = dialogueSentences.filter(
    (sentence) => countCjk(sentence) >= 12 && /[。！？!?]$/.test(sentence),
  ).length;
  const fullRate = dialogueSentences.length === 0 ? undefined : fullLong / dialogueSentences.length;

  let tagCount = 0;
  const tags = new Set<string>();
  const outside = text.replace(QUOTE, ' ');
  for (const tag of AI_STYLE_LEXICON.dialogueTags) {
    const found = countPhrases(outside, [tag]);
    if (found > 0) {
      tags.add(tag);
      tagCount += found;
    }
  }
  const tagDiversity = blocks.length >= 2 && tagCount > 0 ? Math.min(1, tags.size / blocks.length) : undefined;
  return { fullRate, tagDiversity };
}

function sensoryShare(text: string): number | undefined {
  const visual = countPhrases(text, AI_STYLE_LEXICON.visualMarkers);
  const nonVisual = countPhrases(text, AI_STYLE_LEXICON.nonVisualMarkers);
  if (visual + nonVisual < 2) return undefined;
  return nonVisual / (visual + nonVisual);
}

function summaryEndingRate(paragraphs: readonly ParagraphSpan[]): number | undefined {
  if (paragraphs.length < 2) return undefined;
  const summaryPhrases = AI_STYLE_LEXICON.summaryEndings;
  const hit = paragraphs.filter((paragraph) => {
    const finalSentence = [...paragraph.text.split(/(?<=[。！？!?…])/u)].pop()?.trim() ?? '';
    return summaryPhrases.some((phrase) => finalSentence.includes(phrase));
  }).length;
  return hit / paragraphs.length;
}

export function computeAiStyleRawFeatures(text: string, options: AiStyleFeatureOptions = {}): AiStyleRawFeatures {
  const base = computeStyleMetrics(text, { negativePhrases: options.negativePhrases ?? [] });
  const paragraphs = splitParagraphs(text);
  const sentences = base.metrics.sentenceCount > 0 ? splitPlainSentences(text) : [];
  const lengths = sentences.map((sentence) => countCjk(sentence)).filter((length) => length > 0);
  const paragraphLengths = paragraphs.map((paragraph) => countCjk(paragraph.text)).filter((length) => length > 0);
  const lexical = lexicalStats(text);
  const dialogue = dialogueStats(text);
  const chars = base.metrics.charCount;

  const modelPhrases = options.modelPhrases ?? [];
  const values: Record<string, number | undefined> = {
    avg_sentence_len: lengths.length === 0 ? undefined : base.metrics.avgSentenceLen,
    sentence_cv: lengths.length < 2 ? undefined : base.metrics.sentenceCv,
    sentence_entropy: normalizedSentenceEntropy(lengths),
    same_len_run: maxSimilarRun(lengths),
    paragraph_cv: cv(paragraphLengths),
    dialogue_ratio: chars === 0 ? undefined : base.metrics.dialogueRatio,
    ttr: lexical.ttr,
    hapax_ratio: lexical.hapaxRatio,
    function_word_share: lexical.functionWordShare,
    transition_density: chars === 0 ? undefined : densityPer1000(countPhrases(text, AI_STYLE_LEXICON.transitions), chars),
    abstract_emotion_density:
      chars === 0
        ? undefined
        : densityPer1000(countPhrases(text, AI_STYLE_LEXICON.abstractEmotions), chars),
    negative_density:
      options.negativePhrases === undefined || options.negativePhrases.length === 0
        ? undefined
        : densityPer1000(base.metrics.negativeHits, chars),
    gram4_repeat: chars < 4 ? undefined : base.metrics.gram4Repeat,
    summary_ending_rate: summaryEndingRate(paragraphs),
    dialogue_full_sentence_rate: dialogue.fullRate,
    dialogue_tag_diversity: dialogue.tagDiversity,
    sensory_nonvisual_share: sensoryShare(text),
    model_fingerprint_density:
      chars === 0 || modelPhrases.length === 0
        ? undefined
        : densityPer1000(countPhrases(text, modelPhrases), chars),
    // 分轨句长：句数不足 3 时 CV 没有意义（与 sentence_cv 的 sentenceCount<2 同口径，这里更严）
    narrative_sentence_cv:
      base.metrics.narrativeSentenceCount < 3 ? undefined : base.metrics.narrativeCv,
    dialogue_sentence_cv:
      base.metrics.dialogueSentenceCount < 3 ? undefined : base.metrics.dialogueCv,
    dialogue_voice_separation:
      options.characterNames === undefined || options.characterNames.length < 2
        ? undefined
        : dialogueVoiceSeparation(text, options.characterNames).value,
  };

  return {
    version: AI_STYLE_FEATURE_VERSION,
    lexiconVersion: AI_STYLE_LEXICON_VERSION,
    charCount: chars,
    sentenceCount: base.metrics.sentenceCount,
    paragraphCount: paragraphs.length,
    values,
  };
}

function splitPlainSentences(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? '';
    if (char === '\n') {
      if (current.trim() !== '' && CJK_ONE.test(current)) out.push(current.trim());
      current = '';
      continue;
    }
    current += char;
    if ('。！？!?…'.includes(char)) {
      const next = text[index + 1];
      if (next === '”' || next === '」' || next === '’' || next === '』') {
        current += next;
        index += 1;
      }
      if (current.trim() !== '' && CJK_ONE.test(current)) out.push(current.trim());
      current = '';
    }
  }
  if (current.trim() !== '' && CJK_ONE.test(current)) out.push(current.trim());
  return out;
}
