/**
 * S3-AI-03 ⑤：AI 文风风险对抗集（FR-23 / QA-02 §9「对抗」行）。
 *
 * 全是**确定性本地变换**，可复现、可入 CI；口径是「报告退化曲线」，
 * 不要求不掉点——掉多少都如实写出来，不作为门禁。
 * 翻译回译无法离线确定性复现，因此做成可注入项：不注入就标 skipped，不伪造。
 */
'use strict';

import { AI_STYLE_LEXICON } from '@novel/ai-engine';
import { mulberry32 } from '../stats';

const SENTENCE_SPLIT = /(?<=[。！？…！？])/u;

function sentences(text: string): string[] {
  return text
    .split(SENTENCE_SPLIT)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function paragraphs(text: string): string[][] {
  return text
    .split(/\r?\n\s*\r?\n/u)
    .map((block) => sentences(block))
    .filter((list) => list.length > 0);
}

function joinParagraphs(blocks: readonly (readonly string[])[]): string {
  return blocks.map((list) => list.join('')).join('\n\n');
}

/** 删去词典里的显式过渡词，并把紧跟的逗号并掉（模拟「去 AI 味」的第一步）。 */
function stripTransitions(text: string): string {
  let out = text;
  for (const phrase of AI_STYLE_LEXICON.transitions) {
    out = out.split(`${phrase}，`).join('').split(phrase).join('');
  }
  return out;
}

function stripAbstractEmotion(text: string): string {
  let out = text;
  for (const phrase of AI_STYLE_LEXICON.abstractEmotions) {
    out = out.split(phrase).join('手指收紧');
  }
  return out;
}

function dropSummaryEndings(text: string): string {
  const blocks = paragraphs(text).map((list) =>
    list.filter((sentence) => !AI_STYLE_LEXICON.summaryEndings.some((marker) => sentence.includes(marker))),
  );
  return joinParagraphs(blocks.filter((list) => list.length > 0));
}

/** 把长句在逗号处拆短：句长变异系数上升，直接打击 F0 的节奏特征。 */
function breakUniformSentences(text: string): string {
  return paragraphs(text).map((list) => list.flatMap((sentence) => {
    const parts = sentence.split('，').filter((part) => part !== '');
    if (parts.length < 3) return [sentence];
    const half = Math.ceil(parts.length / 2);
    return [`${parts.slice(0, half).join('，')}。`, `${parts.slice(half).join('，')}`];
  })).map((list) => joinParagraphs([list])).join('\n\n');
}

const SYNONYMS: Readonly<Record<string, string>> = {
  看见: '瞧见',
  知道: '心里清楚',
  突然: '猛地',
  轻声: '压低嗓子',
  走: '迈步',
  站: '立',
  说: '开口',
  雨: '细雨',
  灯: '灯火',
  信: '信纸',
};

/** 同义词替换：按 key 长度倒序，避免短词先吃掉长词。 */
function synonymSwap(text: string): string {
  let out = text;
  for (const key of Object.keys(SYNONYMS).sort((a, b) => b.length - a.length)) {
    out = out.split(key).join(SYNONYMS[key] as string);
  }
  return out;
}

function shuffleSentences(text: string, seed: number): string {
  const random = mulberry32(seed);
  return joinParagraphs(
    paragraphs(text).map((list) => {
      const copy = [...list];
      for (let index = copy.length - 1; index > 0; index -= 1) {
        const target = Math.floor(random() * (index + 1));
        const a = copy[index] as string;
        const b = copy[target] as string;
        copy[index] = b;
        copy[target] = a;
      }
      return copy;
    }),
  );
}

/** 混合插入：在人工/他源段落之间插入 donor 段落（真人编辑过的稿件最常见的形态）。 */
function mixInsert(text: string, donor: string): string {
  const blocks = paragraphs(text);
  const extra = paragraphs(donor);
  if (blocks.length === 0 || extra.length === 0) return text;
  const merged: string[][] = [];
  for (const [index, list] of blocks.entries()) {
    merged.push(list);
    const injected = extra[index % extra.length];
    if (injected !== undefined && index % 2 === 1) merged.push(injected);
  }
  return joinParagraphs(merged);
}

/**
 * 风格模仿（近似）：把目标样本的句长序列搬过来。
 *
 * 真实风格模仿需要模型改写，这里只能做**长度层面的近似**，报告必须注明这一点，
 * 不能把它当成「绕过检测的强度」来解读。
 */
function styleMimic(text: string, target: string): string {
  const lengths = sentences(target).map((item) => item.length);
  if (lengths.length === 0) return text;
  const source = sentences(text);
  const out: string[] = [];
  for (const [index, sentence] of source.entries()) {
    const wanted = lengths[index % lengths.length] as number;
    if (sentence.length > wanted * 1.6) {
      const cut = Math.floor(wanted);
      out.push(`${sentence.slice(0, cut)}。`, `${sentence.slice(cut)}`);
    } else {
      out.push(sentence);
    }
  }
  return joinParagraphs([out]);
}

export type AdversarialTransform = (text: string, context: AdversarialContext) => string;

export interface AdversarialContext {
  /** 混合插入 / 风格模仿用的对照文本（通常来自同语料的人类样本）。 */
  readonly donor?: string;
  readonly seed?: number;
}

/** 语料侧的六个对抗族（架构 §8.5.1「对抗」行）。 */
export const ADVERSARIAL_TRANSFORMS: Readonly<Record<string, AdversarialTransform>> = {
  rewrite: (text, context) => synonymSwap(shuffleSentences(breakUniformSentences(text), context.seed ?? 7)),
  synonyms: (text) => synonymSwap(text),
  humanizer: (text) => dropSummaryEndings(stripAbstractEmotion(stripTransitions(text))),
  mixed_insertion: (text, context) => mixInsert(text, context.donor ?? ''),
  style_mimicry: (text, context) => styleMimic(text, context.donor ?? ''),
};

/**
 * 翻译回译需要外部翻译能力（离线不可确定性复现），因此做成注入项。
 * 两跳都要走：正向到中介语言，再反向回到中文。
 */
export interface BackTranslator {
  readonly name: string;
  toPivot(text: string): Promise<string>;
  fromPivot(text: string): Promise<string>;
}

export async function backTranslate(text: string, translator: BackTranslator): Promise<string> {
  const pivot = await translator.toPivot(text);
  if (pivot.trim() === '') throw new Error(`回译中介文本为空（${translator.name}）`);
  const restored = await translator.fromPivot(pivot);
  if (restored.trim() === '') throw new Error(`回译结果为空（${translator.name}）`);
  return restored;
}

export interface AdversarialCase {
  readonly sampleId: string;
  readonly transform: string;
  readonly before: number;
  readonly after: number;
  readonly beforeBand: string;
  readonly afterBand: string;
}

export interface DegradationRow {
  readonly transform: string;
  readonly n: number;
  readonly meanBefore: number;
  readonly meanAfter: number;
  readonly delta: number;
  /** 攻击后仍 ≥55（high 及以上）的比例：越低说明该攻击越有效。 */
  readonly keptHighRate: number;
  readonly downgraded: number;
}

function mean(values: readonly number[]): number {
  return Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100;
}

/** 按对抗族聚合退化曲线。 */
export function summarizeDegradation(cases: readonly AdversarialCase[]): DegradationRow[] {
  const groups = new Map<string, AdversarialCase[]>();
  for (const item of cases) groups.set(item.transform, [...(groups.get(item.transform) ?? []), item]);
  return [...groups]
    .map(([transform, list]) => {
      const before = list.map((item) => item.before);
      const after = list.map((item) => item.after);
      return {
        transform,
        n: list.length,
        meanBefore: mean(before),
        meanAfter: mean(after),
        delta: Math.round((mean(after) - mean(before)) * 100) / 100,
        keptHighRate:
          Math.round((list.filter((item) => item.after >= 55).length / list.length) * 10_000) / 10_000,
        downgraded: list.filter((item) => item.after < item.before).length,
      };
    })
    .sort((a, b) => a.transform.localeCompare(b.transform));
}

export function renderAdversarialReport(input: {
  readonly corpusHash: string;
  readonly generatedAt: string;
  readonly scoringMethod: string;
  readonly rows: readonly DegradationRow[];
  readonly skipped?: readonly string[];
}): string {
  const lines = [
    '# AI 文风风险对抗退化报告',
    '',
    `生成时间：${input.generatedAt}`,
    `语料哈希：${input.corpusHash}`,
    `打分方法：${input.scoringMethod}`,
    '',
    '| 对抗族 | 样本 | 攻击前均分 | 攻击后均分 | Δ | 攻击后仍 ≥55 | 掉分样本数 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...input.rows.map(
      (row) =>
        `| ${row.transform} | ${String(row.n)} | ${String(row.meanBefore)} | ${String(row.meanAfter)} | ${String(row.delta)} | ${String(row.keptHighRate)} | ${String(row.downgraded)} |`,
    ),
    '',
    ...(input.skipped === undefined || input.skipped.length === 0
      ? []
      : [`未覆盖的对抗族：${input.skipped.join('、')}`, '']),
    '> 口径：对抗报告只呈现退化幅度，**不设「不掉点」门禁**（ADR-23 / QA-02 §9）。',
    '> `style_mimicry` 是句长层面的近似模仿，不等于真实风格迁移强度，不可据此解读为「已能绕过」。',
  ];
  return `${lines.join('\n')}\n`;
}
