/**
 * 文风基础指标（S1-AI-07 / PRD 8.5；2026-11-08 检测层加固）。
 *
 * 口径必须与 `ops/fixtures-style.ts` 的独立实现逐条一致（黄金值 4 位小数）：
 * - 切句：按 `。！？!?…` 与换行；句长只数 CJK 字（不含标点）；
 * - 句长 CV：总体标准差 / 均值（除以 n，不是 n-1）；
 * - 对话占比：`“...”` / `「...」` 内 CJK 字数 ÷ 全文 CJK 字数；
 * - 4-gram 重复率：只留 CJK 后 `1 - unique4/total4`；
 * - 清单命中数：给定短语的非重叠子串出现次数。
 *
 * 2026-11-08 追加（只增不改，旧字段口径与黄金值不受影响）：
 * - sentenceStdDev / shortSentenceRate / longSentenceRate：分布特征（Lorn：
 *   「均匀就是AI」；人类句长标准差 >8 字，AI 偏均匀）；
 * - dashRatio：破折号占标点比（>2.5% AI 高风险，人类均值 ~1.1%）；
 * - metaNarrativeHits：元叙述命中（「上一章/这几章/读者会发现」作者工作台口吻）；
 * - notButCount：`不是A，(而)是B` 否定铺垫密度；
 * - densityHits：密度级顺手词命中（每千字给上限，带容错，不一票否决）。
 *
 * 这些指标是文风护栏，不是 AI 内容检测器（burstiness 单指标实测很弱）。
 * 判级集中在 evaluateStyleGates：短文（<minChars）不判级——误报防护优先。
 */
'use strict';

export const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
const CJK_ONE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const SENTENCE_STOPS = new Set(['。', '！', '？', '!', '?', '…']);

export interface DensityPhrase {
  readonly phrase: string;
  /** 每千 CJK 字允许出现次数上限。 */
  readonly perKiloCap: number;
}

export interface StyleMetrics {
  readonly charCount: number;
  readonly sentenceCount: number;
  readonly avgSentenceLen: number;
  readonly sentenceCv: number;
  readonly dialogueRatio: number;
  readonly gram4Repeat: number;
  readonly negativeHits: number;
  // ── 2026-11-08 追加（只增不改） ──
  readonly sentenceStdDev: number;
  readonly shortSentenceRate: number;
  readonly longSentenceRate: number;
  readonly dashRatio: number;
  readonly metaNarrativeHits: number;
  readonly notButCount: number;
  readonly densityHits: number;
  // ── D8 度量分轨（2026-11-09，只增不改） ──
  /**
   * 叙述句（引号外）句长 CV：**节奏判据看这一条**。
   * 混算时一段密集对话会把整体 CV 拉到「看起来很多变」，叙述的齐整反而被盖住。
   */
  readonly narrativeCv: number;
  /** 对话句（引号内）句长 CV：只做「对话是否过于齐整」的独立证据，不参与节奏判级。 */
  readonly dialogueCv: number;
  readonly narrativeSentenceCount: number;
  readonly dialogueSentenceCount: number;
}

export interface NegativeHit {
  readonly phrase: string;
  readonly count: number;
  readonly spans: readonly (readonly [number, number])[];
}

export interface DensityHitDetail {
  readonly phrase: string;
  readonly count: number;
  readonly perKiloCap: number;
  readonly perKilo: number;
}

export interface StyleReport {
  readonly metrics: StyleMetrics;
  readonly hits: readonly NegativeHit[];
  readonly negativeHitPhrases: readonly string[];
  readonly density: readonly DensityHitDetail[];
}

export interface StyleCheckOptions {
  readonly negativePhrases?: readonly string[];
  readonly densityPhrases?: readonly DensityPhrase[];
  /** 元叙述正则（缺省用 META_NARRATIVE_PATTERNS；传 [] 可关闭）。 */
  readonly metaPatterns?: readonly RegExp[];
}

/** 元叙述禁令（Lorn《去AI味重写》：作者工作台口吻，正文中必须为 0）。 */
export const META_NARRATIVE_PATTERNS: readonly RegExp[] = [
  /这几章/u,
  /前几章/u,
  /后面几章/u,
  /上一章/u,
  /下一章/u,
  /本章/u,
  /整章/u,
  /后文会/u,
  /我们会看到/u,
  /读者会发现/u,
  /读者们会发现/u,
];

/** `不是A，(而)是B` 否定铺垫（Lorn：>1.5 次/千字 AI 高风险；修法=直接写 B）。 */
const NOT_BUT_PATTERN = /不是[^。，！？\n]{1,16}[，,]\s*(?:而|还)是/gu;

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

const DIALOGUE_BLOCK = /“([^”]*)”|「([^」]*)」/gu;

/**
 * 把正文切成「叙述轨」与「对话轨」（D8）。
 *
 * 叙述轨把每个引号块替换成一个句末标点，而不是直接删掉——直接删会让
 * 「他说。」+「“走。”」+「门关了。」粘成一句，句长分布跟着变形。
 */
export function splitNarrativeAndDialogue(text: string): {
  readonly narrative: string;
  readonly dialogue: string;
} {
  const narrativeParts: string[] = [];
  const dialogueParts: string[] = [];
  let cursor = 0;
  for (const match of text.matchAll(DIALOGUE_BLOCK)) {
    const start = match.index;
    narrativeParts.push(text.slice(cursor, start));
    narrativeParts.push('。');
    dialogueParts.push(match[1] ?? match[2] ?? '');
    cursor = start + match[0].length;
  }
  narrativeParts.push(text.slice(cursor));
  return { narrative: narrativeParts.join(''), dialogue: dialogueParts.join('\n') };
}

/** 一组句子的句长 CV（总体标准差 / 均值，与 `sentenceCv` 同口径）。 */
function sentenceCvOf(text: string): { readonly cv: number; readonly count: number } {
  const lengths = splitSentences(text).map((sentence) => countCjk(sentence)).filter((length) => length > 0);
  if (lengths.length < 2) return { cv: 0, count: lengths.length };
  const mean = lengths.reduce((sum, length) => sum + length, 0) / lengths.length;
  if (mean === 0) return { cv: 0, count: lengths.length };
  const variance = lengths.reduce((sum, length) => sum + (length - mean) ** 2, 0) / lengths.length;
  return { cv: Math.sqrt(variance) / mean, count: lengths.length };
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

function countPattern(text: string, pattern: RegExp): number {
  // matchAll 强制要求 g 标志；调用方传入的正则可能只带 u，这里统一补
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return [...text.matchAll(new RegExp(pattern.source, flags))].length;
}

/** 破折号占标点比：`——` 次数 ÷ 全部标点次数（空标点返回 0）。 */
function dashRatio(text: string): number {
  const punctuation = text.match(/[。，！？；：、“”‘’《》（）…—,.!?;:'"()]/gu)?.length ?? 0;
  if (punctuation === 0) return 0;
  // `——` 是两个 — 字符，按出现次数计
  const dashes = countPattern(text, /——/gu);
  return dashes / punctuation;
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
  const sentenceStdDev = Math.sqrt(variance);
  const sentenceCv = avgSentenceLen === 0 ? 0 : sentenceStdDev / avgSentenceLen;
  const dialogueRatio = charCount === 0 ? 0 : countDialogueChars(text) / charCount;

  const hits = findNegativeHits(text, options.negativePhrases ?? []);
  const negativeHits = hits.reduce((sum, hit) => sum + hit.count, 0);

  // 密度级顺手词：每千字命中数与上限对比（容错设计，不一票否决）
  const densityPhrases = options.densityPhrases ?? [];
  const density: DensityHitDetail[] = [];
  for (const item of densityPhrases) {
    const count = findNegativeHits(text, [item.phrase]).reduce((sum, hit) => sum + hit.count, 0);
    if (count === 0) continue;
    const perKilo = charCount === 0 ? 0 : (count / charCount) * 1000;
    density.push({ phrase: item.phrase, count, perKiloCap: item.perKiloCap, perKilo });
  }
  const densityHits = density.reduce((sum, item) => sum + item.count, 0);

  const metaPatterns = options.metaPatterns ?? META_NARRATIVE_PATTERNS;
  const metaNarrativeHits = metaPatterns.reduce(
    (sum, pattern) => sum + countPattern(text, pattern),
    0,
  );
  const notButCount = countPattern(text, NOT_BUT_PATTERN);
  const tracks = splitNarrativeAndDialogue(text);
  const narrativeTrack = sentenceCvOf(tracks.narrative);
  const dialogueTrack = sentenceCvOf(tracks.dialogue);

  return {
    metrics: {
      charCount,
      sentenceCount,
      avgSentenceLen,
      sentenceCv,
      dialogueRatio,
      gram4Repeat: gram4Repeat(text),
      negativeHits,
      sentenceStdDev: Math.round(sentenceStdDev * 100) / 100,
      shortSentenceRate:
        sentenceCount === 0 ? 0 : lengths.filter((length) => length <= 5).length / sentenceCount,
      longSentenceRate:
        sentenceCount === 0 ? 0 : lengths.filter((length) => length >= 25).length / sentenceCount,
      dashRatio: Math.round(dashRatio(text) * 10_000) / 10_000,
      metaNarrativeHits,
      notButCount,
      densityHits,
      narrativeCv: Math.round(narrativeTrack.cv * 10_000) / 10_000,
      dialogueCv: Math.round(dialogueTrack.cv * 10_000) / 10_000,
      narrativeSentenceCount: narrativeTrack.count,
      dialogueSentenceCount: dialogueTrack.count,
    },
    hits,
    negativeHitPhrases: hits.map((hit) => hit.phrase),
    density,
  };
}

// ── 门禁判级（误报防护优先；调用方决定 warn/high 各自的处置） ──

export type StyleGateLevel = 'clear' | 'warn' | 'high';

export interface StyleGateResult {
  readonly level: StyleGateLevel;
  readonly reasons: readonly string[];
  /** true = 文本太短或句子太少，本轮不做判级（误报防护）。 */
  readonly skipped: boolean;
}

export interface StyleGateOptions {
  /** 低于该 CJK 字数不判级（默认 800；建议/续写等短文本调用方可调低）。 */
  readonly minChars?: number;
  /** 少于该句数不判分布类门禁（默认 30）。 */
  readonly minSentences?: number;
}

const GATE_MIN_CHARS = 800;
/**
 * 分布类判据的最小句数（D8：20 → 30）。
 * 20 句时长尾分布还估不准，P95 附近的噪声足以把「叙述偏整齐」误判成电报体；
 * 单章 4000 字通常 150 句以上，30 句的门槛不会挡住正常章节。
 */
const GATE_MIN_SENTENCES = 30;
/** 对话句数达到这个量才判「对话是否过于齐整」——少于 12 句的 CV 纯噪声。 */
const DIALOGUE_GRID_MIN_SENTENCES = 12;
/** 对话句长 CV 低于此值 = 每句都差不多长（真实口语起伏远大于此）。 */
const DIALOGUE_GRID_MAX_CV = 0.25;

/**
 * 文风门禁判级。阈值来源：Lorn《去AI味重写》量化指标 + ultimate 句长方差门禁，
 * 全部带误报防护：
 * - 短文不判级（短句占比/标准差在小样本上噪声极大）；
 * - 零容忍套话按「每千字」密度判级（>3/千字 high；>0 warn）——孤立一处不算事故；
 * - 密度级超限 1~2 倍只 warn，>2 倍才 high；
 * - 电报体反向指纹（去AI过头）：短句占比 >60% 或句长标准差 <5 单独 warn，
 *   提示「删过头了」，避免为过检制造新的不自然。
 */
export function evaluateStyleGates(
  report: StyleReport,
  options: StyleGateOptions = {},
): StyleGateResult {
  const minChars = options.minChars ?? GATE_MIN_CHARS;
  const minSentences = options.minSentences ?? GATE_MIN_SENTENCES;
  const m = report.metrics;
  if (m.charCount < minChars) {
    return { level: 'clear', reasons: [], skipped: true };
  }
  const perKilo = (count: number): number => (m.charCount === 0 ? 0 : (count / m.charCount) * 1000);
  const reasons: string[] = [];
  let level: StyleGateLevel = 'clear';

  const push = (next: StyleGateLevel, reason: string): void => {
    reasons.push(reason);
    if (next === 'high' || (next === 'warn' && level === 'clear')) level = next;
  };

  // 零容忍套话：密度判级
  const zeroPerKilo = perKilo(m.negativeHits);
  if (zeroPerKilo > 3) push('high', `zero_phrases_per_kilo=${zeroPerKilo.toFixed(2)}`);
  else if (m.negativeHits > 0) push('warn', `zero_phrases=${m.negativeHits}`);

  // 密度级：单短语超限
  for (const item of report.density) {
    if (item.perKilo > item.perKiloCap * 2) {
      push('high', `density:${item.phrase}=${item.perKilo.toFixed(2)}>${String(item.perKiloCap)}x2`);
    } else if (item.perKilo > item.perKiloCap) {
      push('warn', `density:${item.phrase}=${item.perKilo.toFixed(2)}>${String(item.perKiloCap)}`);
    }
  }

  // 元叙述：出现即 warn（正文不允许作者口吻；对白引用由修订层人工确认）
  if (m.metaNarrativeHits > 0) push('warn', `meta_narrative=${m.metaNarrativeHits}`);

  // 否定铺垫句式：>1.5/千字 warn，>3/千字 high
  const notButPerKilo = perKilo(m.notButCount);
  if (notButPerKilo > 3) push('high', `not_but_per_kilo=${notButPerKilo.toFixed(2)}`);
  else if (notButPerKilo > 1.5) push('warn', `not_but_per_kilo=${notButPerKilo.toFixed(2)}`);

  // 破折号占比：>2.5% warn（Lorn 人类均值 ~1.1%）
  if (m.dashRatio > 0.025) push('warn', `dash_ratio=${m.dashRatio.toFixed(4)}`);

  // 电报体反向指纹：只在句子数足够时判（短文小样本不可靠）
  if (m.sentenceCount >= minSentences) {
    if (m.shortSentenceRate > 0.6) push('warn', `telegraph_short=${(m.shortSentenceRate * 100).toFixed(0)}%`);
    else if (m.sentenceStdDev < 5) push('warn', `telegraph_stddev=${m.sentenceStdDev.toFixed(2)}`);
  }

  /**
   * 对话过于齐整（D8 独立证据）：每句都差不多长、每句都是完整句，是「人物不分场合地讲书面语」
   * 的直接信号。只 warn，不抬到 high——对话本来就可能被人为写得整齐（比如刻意冷场）。
   */
  if (
    m.dialogueSentenceCount >= DIALOGUE_GRID_MIN_SENTENCES &&
    m.dialogueCv > 0 &&
    m.dialogueCv < DIALOGUE_GRID_MAX_CV
  ) {
    push('warn', `dialogue_uniform_cv=${m.dialogueCv.toFixed(3)}`);
  }

  return { level, reasons, skipped: false };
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
