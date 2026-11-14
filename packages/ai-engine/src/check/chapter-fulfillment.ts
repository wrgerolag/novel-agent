/**
 * 本章兑现检查（C4）：防「空转章」——正文写了 4000 字，但章纲里的信息增量没出现、
 * 章末钩子没落地、主要人物谁都没变。
 *
 * 这是**纯规则**判定，不调模型：
 * - 生成后旁路跑一次，几毫秒；
 * - 失败也不阻断——它只能提示「这一章可能白写了」，最终裁决永远是作者。
 *
 * 为什么不用语义相似度：本机没有可用的嵌入服务时整条链路会降级成「永远通过」，
 * 那比没有检查更危险。关键词命中会有误报，但至少是确定的、可解释的。
 */
'use strict';

/** 名词性停用词：这些词在任何一章都会出现，拿它判「兑现」等于永远通过。 */
const STOP_TERMS = new Set([
  '他们',
  '我们',
  '你们',
  '什么',
  '这个',
  '那个',
  '自己',
  '已经',
  '没有',
  '可以',
  '一个',
  '不是',
  '就是',
  '还是',
  '这样',
  '那样',
  '因为',
  '所以',
  '但是',
  '如果',
  '然后',
  '现在',
  '当时',
  '之后',
  '之前',
  '这里',
  '那里',
  '时候',
  '事情',
  '东西',
  '地方',
  '感觉',
  '知道',
  '看到',
  '觉得',
  '开始',
  '结束',
  '继续',
  '于是',
  '终于',
  '似乎',
  '仿佛',
]);

let segmenter: Intl.Segmenter | null = null;
function getSegmenter(): Intl.Segmenter {
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' });
  return segmenter;
}

/** 取实词（长度 ≥2、非停用词）。同一段里重复出现只算一次。 */
export function keyTerms(text: string): string[] {
  const out = new Set<string>();
  for (const part of getSegmenter().segment(text)) {
    if (!part.isWordLike) continue;
    const word = part.segment.trim();
    if (word.length < 2) continue;
    if (STOP_TERMS.has(word)) continue;
    if (/^\d+$/u.test(word)) continue;
    out.add(word);
  }
  return [...out];
}

interface TermMatch {
  readonly hit: boolean;
  readonly ratio: number;
  readonly missing: readonly string[];
}

function matchTerms(expected: string, haystack: string, threshold: number): TermMatch {
  const terms = keyTerms(expected);
  if (terms.length === 0) return { hit: false, ratio: 0, missing: [] };
  const missing = terms.filter((term) => !haystack.includes(term));
  const ratio = (terms.length - missing.length) / terms.length;
  return { hit: ratio >= threshold, ratio: Math.round(ratio * 1000) / 1000, missing };
}

export interface ChapterFulfillmentInput {
  readonly body: string;
  /** 章纲事件（每条一句）。 */
  readonly events?: readonly string[];
  /** 本章信息增量：读者读完必须多知道的那件事。 */
  readonly infoGain?: string | null;
  /** 章末钩子。 */
  readonly hook?: string | null;
  readonly characterNames?: readonly string[];
}

export interface ChapterFulfillmentResult {
  readonly status: 'fulfilled' | 'partial' | 'stalled';
  readonly score: number;
  readonly infoGain: TermMatch | null;
  readonly hook: TermMatch | null;
  readonly events: readonly { readonly text: string; readonly hit: boolean; readonly ratio: number }[];
  readonly missingEvents: readonly string[];
  readonly characters: readonly { readonly name: string; readonly moved: boolean }[];
  readonly reasons: readonly string[];
}

/** 章末只看后 30%（至少 300 字）：钩子要落在收尾处，不是散在全章。 */
function tailOf(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length <= 300) return trimmed;
  return trimmed.slice(Math.max(0, Math.floor(trimmed.length * 0.7)));
}

/**
 * 人物「有变化」的判定：他所在的那句话里出现了动作、说话动作或台词。
 *
 * 为什么不用 `extractPlotFacts` 的事件表：那张表只有 20 多个多字动词，
 * 用来判「剧情有没有被改写」够用（宁少不误），但用来判「这一章他动过没有」
 * 会把「林昭站起来，把账册塞进怀里」判成没动——误报比漏报更伤作者信任。
 */
const MOVEMENT_MARKERS = [
  '说',
  '问',
  '答',
  '道',
  '喊',
  '叫',
  '笑',
  '点头',
  '摇头',
  '转身',
  '抬手',
  '低头',
  '抬头',
  '站起来',
  '坐下',
  '起身',
  '走进',
  '走出',
  '推开',
  '拿起',
  '放下',
  '合上',
  '打开',
  '递给',
  '接过',
  '抓住',
  '松开',
  '看了',
  '听着',
  '想起',
  '决定',
  '跑',
  '退后',
  '上前',
] as const;

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[。！？!?…\n])/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '');
}

function movedCharacters(body: string, names: readonly string[]): { name: string; moved: boolean }[] {
  const present = names.filter((name) => name.trim() !== '' && body.includes(name));
  if (present.length === 0) return [];
  const sentences = sentencesOf(body);
  const quotes = body.match(/“[^”]*”|「[^」]*」/gu) ?? [];
  const quoted = new Set(quotes.flatMap((quote) => present.filter((name) => quote.includes(name))));
  return present.map((name) => {
    const own = sentences.filter((sentence) => sentence.includes(name));
    const moved =
      quoted.has(name) ||
      own.some(
        (sentence) =>
          MOVEMENT_MARKERS.some((marker) => sentence.includes(marker)) ||
          /“[^”]*”|「[^」]*」/u.test(sentence),
      );
    return { name, moved };
  });
}

export function checkChapterFulfillment(input: ChapterFulfillmentInput): ChapterFulfillmentResult {
  const body = input.body;
  const reasons: string[] = [];
  if (body.trim().length < 500) {
    return {
      status: 'stalled',
      score: 0,
      infoGain: null,
      hook: null,
      events: [],
      missingEvents: [],
      characters: [],
      reasons: ['正文不足 500 字，无法判定是否推进'],
    };
  }
  const infoGain =
    input.infoGain === null || input.infoGain === undefined || input.infoGain.trim() === ''
      ? null
      : matchTerms(input.infoGain, body, 0.5);
  const hook =
    input.hook === null || input.hook === undefined || input.hook.trim() === ''
      ? null
      : matchTerms(input.hook, tailOf(body), 0.4);
  const eventResults = (input.events ?? [])
    .filter((event) => event.trim() !== '')
    .map((event) => {
      const match = matchTerms(event, body, 0.5);
      return { text: event, hit: match.hit, ratio: match.ratio };
    });
  const missingEvents = eventResults.filter((item) => !item.hit).map((item) => item.text);
  const characters = movedCharacters(body, input.characterNames ?? []);
  const moved = characters.filter((item) => item.moved).length;

  // 三块按可用性加权：没有 infoGain/hook 时不参与，不按「缺失=0 分」冤枉作者。
  const parts: { weight: number; score: number }[] = [];
  if (infoGain !== null) parts.push({ weight: 0.4, score: infoGain.hit ? 1 : infoGain.ratio });
  if (hook !== null) parts.push({ weight: 0.3, score: hook.hit ? 1 : hook.ratio });
  if (eventResults.length > 0) {
    const ratio = eventResults.filter((item) => item.hit).length / eventResults.length;
    parts.push({ weight: 0.2, score: ratio });
  }
  if (characters.length > 0) parts.push({ weight: 0.3, score: moved / characters.length });
  const totalWeight = parts.reduce((sum, part) => sum + part.weight, 0);
  const score = totalWeight === 0 ? 1 : parts.reduce((sum, part) => sum + part.weight * part.score, 0) / totalWeight;

  if (infoGain !== null && !infoGain.hit) {
    reasons.push(`信息增量没落地：${infoGain.missing.slice(0, 4).join('、')}`);
  }
  if (hook !== null && !hook.hit) {
    reasons.push(`章末钩子没有兑现：${hook.missing.slice(0, 4).join('、')}`);
  }
  if (missingEvents.length > 0) {
    reasons.push(`章纲事件未出现：${missingEvents.slice(0, 2).join('；')}`);
  }
  if (characters.length > 0 && moved === 0) {
    reasons.push('主要人物只出场、没有动作或台词');
  }

  const status = score >= 0.75 ? 'fulfilled' : score >= 0.45 ? 'partial' : 'stalled';
  return {
    status,
    score: Math.round(score * 1000) / 1000,
    infoGain,
    hook,
    events: eventResults,
    missingEvents,
    characters,
    reasons,
  };
}

/**
 * C4 闭环（2026-11-11）：最近章兑现检查的「欠账快照」，用于注入下一章的 L4。
 *
 * 实测（32 章批量）：24/32 章 stalled、约半数章有章纲事件根本没写出来，但检测
 * 只发 warning 不回流——模型每章都在犯同样的错。把欠账写回提示词是最便宜的闭环：
 * 不加调用、不重写，只让下一章「知道上一章漏了什么」。
 */
export interface FulfillmentCarryoverFinding {
  readonly chapterNo: number;
  readonly status: 'fulfilled' | 'partial' | 'stalled' | string;
  readonly score: number;
  readonly missingEvents: readonly string[];
  readonly reasons: readonly string[];
}

/** 只带走真正迟钝的章：stalled 且分数低于此线才值得占用下一章的提示词预算。 */
export const CARRYOVER_MIN_SCORE = 0.45;
/** 最多携带的欠账章数（2 = 上一章 + 更早一章；再多会稀释主笔对章纲的注意力）。 */
export const CARRYOVER_MAX_CHAPTERS = 2;

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/**
 * 渲染「前情兑现约束」块；没有值得携带的欠账时返回 ''（调用方按空串跳过注入）。
 *
 * 指令必须可执行：说「写具体」没用，要说「哪件事没写出、落笔标准是什么、
 * 什么样的收尾不允许」。这条块是给模型的硬约束，不是给人看的质检报告。
 */
export function buildCarryoverBlock(findings: readonly FulfillmentCarryoverFinding[]): string {
  const stalled = findings
    .filter((item) => item.status === 'stalled' && item.score < CARRYOVER_MIN_SCORE)
    .slice(0, CARRYOVER_MAX_CHAPTERS);
  if (stalled.length === 0) return '';
  const lines: string[] = [];
  for (const finding of stalled) {
    const label = finding.chapterNo > 0 ? `第 ${String(finding.chapterNo)} 章` : '上一章';
    lines.push(`【前情兑现约束·${label}（兑现分 ${finding.score.toFixed(2)}）】`);
    for (const event of finding.missingEvents.slice(0, 2)) {
      lines.push(`- 章纲事件未落实：「${clip(event, 60)}」——本章剧情若延续该线，必须正面写出这一幕，不许只在对话里带过。`);
    }
    for (const reason of finding.reasons.slice(0, 2)) {
      if (reason.startsWith('信息增量没落地')) {
        lines.push('- 信息增量必须落在具体场景：用动作、对话与可见后果呈现，禁止用总结句、情绪词或旁白解释代替情节推进。');
      } else if (reason.startsWith('章末钩子没有兑现')) {
        lines.push('- 章末必须收在悬而未决的新变化上（新信息/新动作/新威胁），禁止用「夜深了」「新的一天开始了」这类无信息收尾。');
      } else if (reason.startsWith('章纲事件未出现')) {
        lines.push('- 对照【章纲】逐条核对：每条事件在正文里都要有对应的场景描写，写不下的宁可在章纲允许范围内减事件，不许写完才发现漏掉。');
      }
    }
  }
  if (lines.length === 0) return '';
  return `\n${lines.join('\n')}`;
}
