/**
 * 角色声音指纹（D4/C3）：把「这个人怎么说话」变成可计算、可注入、可检测的一层。
 *
 * 为什么只有这一层不能靠负面词表解决：读者判断「AI 写的」最常用的一句是
 * 「这几个人说话一模一样」。往负面清单里加词只会让所有人一起变平，
 * 唯一有效的方向是给每个人一条**正向、可执行**的声音卡。
 *
 * 三个出口共用同一份抽取结果：
 * 1. 注入——`renderVoiceCards` 生成 L4 的「本章对话声音卡」（每人一两行）；
 * 2. 检测——`dialogueVoiceSeparation` 给出两两分布距离，越低越平；
 * 3. 存储——`CharacterVoice` 落到 `bible_characters.voice_json`（迁移 0058）。
 *
 * 全部确定性统计，不调用模型：同一段正文永远得到同一份指纹。
 */
'use strict';

import { countCjk } from './metrics';

export const CHARACTER_VOICE_VERSION = 'character-voice-v1';

/** 台词样本少于该值不建卡（D4 冷启动口径）：5 句以下的句长均值没有意义。 */
export const VOICE_MIN_SAMPLES = 5;

export interface CharacterVoice {
  readonly version: string;
  readonly sampleCount: number;
  readonly avgSentenceLen: number;
  readonly sentenceLenStdDev: number;
  readonly questionRate: number;
  readonly exclaimRate: number;
  readonly ellipsisRate: number;
  readonly dashRate: number;
  readonly catchphrases: readonly string[];
  readonly formalShare: number;
  readonly builtAt: string;
  readonly fromChapterTo: number | null;
}

export interface VoicePairDistance {
  readonly a: string;
  readonly b: string;
  /** 0–1；越低说明两人说话越像。 */
  readonly distance: number;
  /** 句长分布 JS 散度的平方根（0–1）。 */
  readonly lengthDistance: number;
  /** 口头禅重合度（0=完全不重合，1=完全一样）。 */
  readonly catchphraseOverlap: number;
  readonly samplesA: number;
  readonly samplesB: number;
}

export interface VoiceSeparation {
  /** 两两距离的均值；可用人物不足 2 人时为 undefined。 */
  readonly value: number | undefined;
  readonly pairs: readonly VoicePairDistance[];
}

/** 引号内、且归属可判定的台词。 */
interface DialogueSample {
  readonly speaker: string;
  readonly text: string;
}

const QUOTE_PATTERN = /“([^”]*)”|「([^」]*)」/gu;
const SENTENCE_END = /[。！？!?…]/u;

/**
 * 归属窗口：中文小说里「某某说」通常紧贴引号，前后各 40/20 字足够覆盖
 * 「林昭把杯子放下，说：『…』」这类插入语，又不至于把上一段的说话人带进来。
 */
const BEFORE_WINDOW = 40;
const AFTER_WINDOW = 20;

function splitSentences(paragraph: string): string[] {
  const out: string[] = [];
  let buffer = '';
  for (const char of paragraph) {
    buffer += char;
    if (SENTENCE_END.test(char)) {
      out.push(buffer);
      buffer = '';
    }
  }
  if (buffer.trim() !== '') out.push(buffer);
  return out.map((item) => item.trim()).filter((item) => countCjk(item) > 0);
}

function nearestName(window: string, names: readonly string[], fromEnd: boolean): { name: string; distance: number } | null {
  let best: { name: string; distance: number } | null = null;
  for (const name of names) {
    if (name === '') continue;
    const index = fromEnd ? window.lastIndexOf(name) : window.indexOf(name);
    if (index < 0) continue;
    // 「对林昭说」里的林昭是宾语，说话的是别人——跳过这类出现
    const lead = window.slice(Math.max(0, index - 2), index);
    if (fromEnd && /[对向跟给朝冲]/u.test(lead)) continue;
    // 长名优先：同时出现「林昭」与「林昭然」时，后者才是真归属
    const distance = fromEnd ? window.length - (index + name.length) : index;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && name.length > best.name.length)
    ) {
      best = { name, distance };
    }
  }
  return best;
}

/** 引号前的最后一个句子（或段落）片段：归属只看这个片段里的名字。 */
function lastClause(window: string): string {
  const cut = Math.max(
    window.lastIndexOf('。'),
    window.lastIndexOf('！'),
    window.lastIndexOf('？'),
    window.lastIndexOf('!'),
    window.lastIndexOf('?'),
    window.lastIndexOf('…'),
    window.lastIndexOf('\n'),
  );
  return cut < 0 ? window : window.slice(cut + 1);
}

/** 后置归属（「……”林昭说。」）要求紧跟说话动词，否则宁可不归属。 */
const AFTER_TAG = /^[^，。！？\n]{0,4}[说道问答喊吼叫应嘟囔嘀咕哼叹]/u;

/**
 * 把正文里的引号台词按邻近人名归属。判不出来的直接丢弃——宁少不脏：
 * 一条错误归属会把两个人的指纹搅在一起，比少几句样本坏得多。
 *
 * 顺序很关键：先看「引号前的最后一句」。`林昭说：“行吧。” 老周摇了摇头：“……”`
 * 这种写法里，引号后 20 字内就出现了下一个说话人，先看后面必然归错。
 */
export function attributeDialogues(text: string, names: readonly string[]): DialogueSample[] {
  const known = [...new Set(names.map((name) => name.trim()).filter((name) => name !== ''))].sort(
    (left, right) => right.length - left.length,
  );
  if (known.length === 0) return [];
  const out: DialogueSample[] = [];
  for (const match of text.matchAll(QUOTE_PATTERN)) {
    const quote = (match[1] ?? match[2] ?? '').trim();
    if (countCjk(quote) === 0) continue;
    const start = match.index ?? 0;
    const before = text.slice(Math.max(0, start - BEFORE_WINDOW), start);
    const after = text.slice(start + match[0].length, start + match[0].length + AFTER_WINDOW);
    let speaker: string | null = null;
    const clause = lastClause(before);
    const inClause = nearestName(clause, known, true);
    if (inClause !== null && clause.length <= 30) {
      speaker = inClause.name;
    } else {
      const inAfter = nearestName(after, known, false);
      if (inAfter !== null) {
        const tail = after.slice(inAfter.distance + inAfter.name.length);
        if (AFTER_TAG.test(tail)) speaker = inAfter.name;
      }
    }
    if (speaker === null) continue;
    out.push({ speaker, text: quote });
  }
  return out;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdDev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const avg = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - avg) ** 2)));
}

/** 书面/文言味儿的粗粒度标记（多字形式，避免单字命中日常用词）。 */
const FORMAL_MARKERS = [
  '未曾',
  '不曾',
  '如此',
  '若是',
  '倘若',
  '何况',
  '莫非',
  '岂能',
  '何必',
  '既然',
  '纵然',
  '虽则',
  '是以',
  '故而',
  '方才',
  '如今',
  '此刻',
  '已然',
  '究竟',
  '端的',
  '便是',
  '便是',
  '亦是',
  '皆',
  '焉',
  '矣',
];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function countOccurrences(text: string, phrase: string): number {
  let total = 0;
  let cursor = 0;
  while (true) {
    const found = text.indexOf(phrase, cursor);
    if (found < 0) break;
    total += 1;
    cursor = found + phrase.length;
  }
  return total;
}

function charNgrams(text: string, min: number, max: number): Map<string, number> {
  const counts = new Map<string, number>();
  const chars = Array.from(text);
  for (let size = min; size <= max; size += 1) {
    for (let index = 0; index + size <= chars.length; index += 1) {
      const gram = chars.slice(index, index + size).join('');
      if (!/^[\u3400-\u4dbf\u4e00-\u9fff]+$/u.test(gram)) continue;
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * 口头禅：2–4 字，在本人的 ≥3 次出现里跨越 **≥2 段不同台词**，且集中度 ≥60%
 * （别人也在说就不算他的）。
 *
 * 为什么要卡「不同台词」：同一句话重复十遍也会让「今天天气」这种普通搭配
 * 凑够次数，但它不是口头禅，只是这一句的内容。反过来，真正的口头禅
 * 常在两句不同的话里各出现一次（「行吧。」「行吧，你说了算。」），
 * 所以门槛是 2 段而不是 3 段。
 */
function pickCatchphrases(
  ownSamples: readonly string[],
  otherSamples: readonly (readonly string[])[],
  limit = 3,
): string[] {
  const own = ownSamples.join('\n');
  const uniqueOwn = [...new Set(ownSamples)];
  const uniqueOthers = otherSamples.map((samples) => [...new Set(samples)]);
  const occurrences = charNgrams(own, 2, 4);
  const candidates: { phrase: string; count: number; share: number }[] = [];
  for (const [phrase, count] of occurrences) {
    if (count < 3) continue;
    const distinct = uniqueOwn.filter((sample) => sample.includes(phrase)).length;
    if (distinct < 2) continue;
    const elsewhere = uniqueOthers.reduce(
      (sum, samples) => sum + samples.filter((sample) => sample.includes(phrase)).length,
      0,
    );
    const share = distinct / (distinct + elsewhere);
    if (share < 0.6) continue;
    candidates.push({ phrase, count: distinct, share });
  }
  candidates.sort((left, right) => {
    if (right.phrase.length !== left.phrase.length) return right.phrase.length - left.phrase.length;
    if (right.count !== left.count) return right.count - left.count;
    return right.share - left.share;
  });
  const picked: string[] = [];
  for (const candidate of candidates) {
    if (picked.length >= limit) break;
    if (picked.some((item) => item.includes(candidate.phrase) || candidate.phrase.includes(item))) continue;
    picked.push(candidate.phrase);
  }
  return picked;
}

/**
 * 按人物抽取声音指纹。只对「有 ≥5 句可归属台词」的人物建卡；
 * 其余返回空数组里的缺席（调用方用 `has()` 判）。
 */
export function extractCharacterVoices(
  text: string,
  names: readonly string[],
  options: { readonly builtAt?: string; readonly fromChapterTo?: number | null } = {},
): Map<string, CharacterVoice> {
  const samples = attributeDialogues(text, names);
  const bySpeaker = new Map<string, DialogueSample[]>();
  for (const sample of samples) {
    bySpeaker.set(sample.speaker, [...(bySpeaker.get(sample.speaker) ?? []), sample]);
  }
  const builtAt = options.builtAt ?? new Date().toISOString();
  const out = new Map<string, CharacterVoice>();
  for (const [speaker, own] of bySpeaker) {
    if (own.length < VOICE_MIN_SAMPLES) continue;
    const sentences = own.flatMap((sample) => splitSentences(sample.text));
    if (sentences.length < VOICE_MIN_SAMPLES) continue;
    const lengths = sentences.map((sentence) => countCjk(sentence));
    const joined = own.map((sample) => sample.text).join('\n');
    const ownSamples = own.map((sample) => sample.text);
    const otherSamples = [...bySpeaker.entries()]
      .filter(([name]) => name !== speaker)
      .map(([, items]) => items.map((item) => item.text));
    const formalHits = FORMAL_MARKERS.reduce((sum, marker) => sum + countOccurrences(joined, marker), 0);
    out.set(speaker, {
      version: CHARACTER_VOICE_VERSION,
      sampleCount: sentences.length,
      avgSentenceLen: round2(mean(lengths)),
      sentenceLenStdDev: round2(stdDev(lengths)),
      questionRate: round3(sentences.filter((sentence) => /[？?]/u.test(sentence)).length / sentences.length),
      exclaimRate: round3(sentences.filter((sentence) => /[！!]/u.test(sentence)).length / sentences.length),
      ellipsisRate: round3(sentences.filter((sentence) => /…|\.{3,}/u.test(sentence)).length / sentences.length),
      dashRate: round3(sentences.filter((sentence) => /——/u.test(sentence)).length / sentences.length),
      catchphrases: pickCatchphrases(ownSamples, otherSamples),
      formalShare: round3(formalHits / Math.max(1, countCjk(joined)) * 10),
      builtAt,
      fromChapterTo: options.fromChapterTo ?? null,
    });
  }
  return out;
}

const LENGTH_BINS = [5, 10, 16, 24] as const;

function lengthHistogram(lengths: readonly number[]): number[] {
  const bins = new Array<number>(LENGTH_BINS.length + 1).fill(0);
  for (const length of lengths) {
    let index: number = LENGTH_BINS.length;
    for (let cursor = 0; cursor < LENGTH_BINS.length; cursor += 1) {
      const edge = LENGTH_BINS[cursor];
      if (edge !== undefined && length <= edge) {
        index = cursor;
        break;
      }
    }
    bins[index] = (bins[index] ?? 0) + 1;
  }
  const total = lengths.length === 0 ? 1 : lengths.length;
  return bins.map((count) => count / total);
}

function jensenShannon(left: readonly number[], right: readonly number[]): number {
  let divergence = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    const mid = (a + b) / 2;
    if (a > 0 && mid > 0) divergence += 0.5 * a * Math.log2(a / mid);
    if (b > 0 && mid > 0) divergence += 0.5 * b * Math.log2(b / mid);
  }
  return Math.max(0, Math.min(1, divergence));
}

/** 台词文本（按人物）——检测与建卡共用的中间产物。 */
export function collectDialogueTexts(text: string, names: readonly string[]): Map<string, string[]> {
  const bySpeaker = new Map<string, string[]>();
  for (const sample of attributeDialogues(text, names)) {
    const sentences = splitSentences(sample.text);
    if (sentences.length === 0) continue;
    bySpeaker.set(sample.speaker, [...(bySpeaker.get(sample.speaker) ?? []), ...sentences]);
  }
  return bySpeaker;
}

/**
 * 两两声音距离：句长分布 JS 散度（开方，变成 0–1 的距离）+ 口头禅重合度的补。
 * 权重偏向句长——口头禅只是显性标记，节奏才是「一听就知道是谁」的主因。
 */
export function dialogueVoiceSeparation(text: string, names: readonly string[]): VoiceSeparation {
  const bySpeaker = collectDialogueTexts(text, names);
  const eligible = [...bySpeaker.entries()]
    .filter(([, sentences]) => sentences.length >= VOICE_MIN_SAMPLES)
    .map(([name, sentences]) => ({
      name,
      sentences,
      histogram: lengthHistogram(sentences.map((sentence) => countCjk(sentence))),
      phrases: pickCatchphrases(
        sentences,
        [...bySpeaker.entries()].filter(([other]) => other !== name).map(([, items]) => items),
      ),
    }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  if (eligible.length < 2) return { value: undefined, pairs: [] };
  const pairs: VoicePairDistance[] = [];
  for (let i = 0; i < eligible.length; i += 1) {
    for (let j = i + 1; j < eligible.length; j += 1) {
      const left = eligible[i];
      const right = eligible[j];
      if (left === undefined || right === undefined) continue;
      const lengthDistance = Math.sqrt(jensenShannon(left.histogram, right.histogram));
      const shared = left.phrases.filter((phrase) => right.phrases.includes(phrase)).length;
      const union = new Set([...left.phrases, ...right.phrases]).size;
      // 两边都没抓到口头禅 = 没有区分证据，按「不重合」算会凭空给 0.3 的分差
      const overlap = union === 0 ? 1 : shared / union;
      pairs.push({
        a: left.name,
        b: right.name,
        distance: round3(0.7 * lengthDistance + 0.3 * (1 - overlap)),
        lengthDistance: round3(lengthDistance),
        catchphraseOverlap: round3(overlap),
        samplesA: left.sentences.length,
        samplesB: right.sentences.length,
      });
    }
  }
  return { value: round3(mean(pairs.map((pair) => pair.distance))), pairs };
}

export interface VoiceCardLine {
  readonly name: string;
  readonly line: string;
}

/**
 * 把指纹翻成可执行的一句话。只写「模型能照着做的」，不写形容词：
 * 「平均 9 字、问句多、口头禅『行吧』」能让主笔落笔，「说话有辨识度」不能。
 */
export function describeVoice(name: string, voice: CharacterVoice): VoiceCardLine {
  const parts: string[] = [`平均 ${String(Math.round(voice.avgSentenceLen))} 字`];
  if (voice.questionRate >= 0.25) parts.push('问句多');
  else if (voice.questionRate === 0) parts.push('从不发问');
  if (voice.exclaimRate >= 0.15) parts.push('语气急，多用感叹');
  if (voice.ellipsisRate >= 0.15) parts.push('话常说一半，爱用省略号');
  if (voice.dashRate >= 0.1) parts.push('常被打断或自我打断');
  const ratio = voice.avgSentenceLen === 0 ? 0 : voice.sentenceLenStdDev / voice.avgSentenceLen;
  if (ratio >= 0.6) parts.push('句子忽长忽短');
  else if (ratio <= 0.25) parts.push('句子长短很稳');
  if (voice.formalShare >= 0.3) parts.push('用词偏书面');
  if (voice.catchphrases.length > 0) {
    parts.push(`口头禅${voice.catchphrases.map((phrase) => `「${phrase}」`).join('')}`);
  }
  return { name, line: `${name}：${parts.join('，')}。` };
}

/**
 * L4 的「本章对话声音卡」。按台词量降序取前 4 人——配角声音写得再细也用不上，
 * 反而挤占 L4 的注意力预算。
 */
export function renderVoiceCards(
  voices: ReadonlyMap<string, CharacterVoice>,
  limit = 4,
): string {
  const lines = [...voices.entries()]
    .sort((left, right) => right[1].sampleCount - left[1].sampleCount)
    .slice(0, limit)
    .map(([name, voice]) => describeVoice(name, voice).line);
  if (lines.length === 0) return '';
  return [
    '【本章对话声音卡】各人按下面的说法说话，不要所有人一个腔调：',
    ...lines,
  ].join('\n');
}
