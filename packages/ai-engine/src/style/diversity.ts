/**
 * 叙事多样性（D7/C5）：防「越改越像」。
 *
 * 现有指标都是**章内静态统计**，它们会奖励「每章都过检」，却看不见
 * 「十章像一个模子」——同型开场、同型钩子、同一批意象反复出现。
 * 这一层只做跨章/跨候选的对照，**只提示不阻断**（叫多样性，不叫 AI 率）。
 *
 * 全部确定性规则，不调模型：分类错了也只是提示不准，不会影响成稿。
 */
'use strict';

export interface DiversityChapterInput {
  readonly chapterNo: number;
  readonly body: string;
  /** 章纲钩子（没有章纲时为空，钩子熵会少一个样本而不是判 0）。 */
  readonly hook?: string | null;
}

export type OpeningKind = 'dialogue' | 'scene' | 'psychology' | 'action';
export type HookKind = 'question' | 'change' | 'decision' | 'aftertaste' | 'other';

const OPENING_LABELS: Readonly<Record<OpeningKind, string>> = {
  dialogue: '对话开场',
  scene: '环境开场',
  psychology: '心理开场',
  action: '动作开场',
};

const HOOK_LABELS: Readonly<Record<HookKind, string>> = {
  question: '未解疑问',
  change: '新变化',
  decision: '决定/行动',
  aftertaste: '情绪余韵',
  other: '其他',
};

const SCENE_MARKERS = ['雨', '雪', '风', '光', '夜', '晨', '天', '云', '雾', '街', '屋', '院', '灯', '山', '水', '河', '窗', '门', '树', '墙'];
const PSYCHOLOGY_MARKERS = ['想', '觉得', '感到', '心里', '记得', '明白', '害怕', '希望', '担心', '后悔'];
const CHANGE_MARKERS = ['突然', '忽然', '却', '出现', '来了', '多了', '变了', '异样', '不对', '响了', '有人'];
const DECISION_MARKERS = ['决定', '必须', '明天', '天亮', '立刻', '马上', '要', '得去', '走'];
const AFTERTASTE_MARKERS = ['沉默', '安静', '很久', '余', '想着', '睡', '没有回答', '一句话'];

function firstSentence(body: string): string {
  const match = /^[\s\S]*?[。！？!?…\n]/u.exec(body.trim());
  return (match?.[0] ?? body.trim().slice(0, 60)).trim();
}

/**
 * 开场类型：只看第一句。
 *
 * 顺序是「对话 → 心理 → 环境 → 动作」：
 * 心理句常以「他觉得…」开头，跟动作句长得一样，所以心理词优先；
 * 环境句要求**不以人称代词开头**——「他推门进去」里的「门」不是环境描写。
 */
export function classifyOpening(body: string): OpeningKind {
  const sentence = firstSentence(body);
  if (/^[“「]/u.test(sentence)) return 'dialogue';
  if (PSYCHOLOGY_MARKERS.some((marker) => sentence.includes(marker))) return 'psychology';
  const head = sentence.slice(0, 6);
  if (!/^[他她我你]/u.test(sentence) && SCENE_MARKERS.some((marker) => head.includes(marker))) {
    return 'scene';
  }
  return 'action';
}

export function classifyHook(hook: string): HookKind {
  const text = hook.trim();
  if (text === '') return 'other';
  if (/[？?]/u.test(text) || /(为什么|究竟|是谁|怎么|什么|难道)/u.test(text)) return 'question';
  if (CHANGE_MARKERS.some((marker) => text.includes(marker))) return 'change';
  if (DECISION_MARKERS.some((marker) => text.includes(marker))) return 'decision';
  if (AFTERTASTE_MARKERS.some((marker) => text.includes(marker))) return 'aftertaste';
  return 'other';
}

function normalizedEntropy(counts: readonly number[], categories: number): number {
  const total = counts.reduce((sum, value) => sum + value, 0);
  if (total === 0 || categories < 2) return 0;
  let entropy = 0;
  for (const count of counts) {
    if (count === 0) continue;
    const p = count / total;
    entropy -= p * Math.log2(p);
  }
  return Math.round((entropy / Math.log2(categories)) * 1000) / 1000;
}

let segmenter: Intl.Segmenter | null = null;
function getSegmenter(): Intl.Segmenter {
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' });
  return segmenter;
}

const IMAGERY_STOP = new Set(['他们', '我们', '你们', '自己', '什么', '这个', '那个', '一个', '已经', '没有', '可以', '就是', '还是', '这样', '那样', '时候', '东西', '地方']);

/** 取本章的高频意象词（名词性词条，按出现次数取前 k）。 */
export function topImagery(body: string, k = 20): string[] {
  const counts = new Map<string, number>();
  for (const part of getSegmenter().segment(body)) {
    if (!part.isWordLike) continue;
    const word = part.segment.trim();
    if (word.length < 2 || IMAGERY_STOP.has(word)) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
    .slice(0, k)
    .map(([word]) => word);
}

function jaccard(left: readonly string[], right: readonly string[]): number {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const item of a) {
    if (b.has(item)) shared += 1;
  }
  return shared / (a.size + b.size - shared);
}

export interface NarrativeDiversity {
  readonly chapters: number;
  /** 开场类型分布熵（0–1，越高越多样）。 */
  readonly openingEntropy: number;
  /** 章末钩子类型分布熵（0–1）。 */
  readonly hookEntropy: number;
  /** 相邻章意象集合的平均 Jaccard（越低越好）。 */
  readonly imageryOverlap: number;
  readonly openings: Readonly<Record<string, number>>;
  readonly hooks: Readonly<Record<string, number>>;
  /** 人类可读的提示，只在明显单一时给。 */
  readonly warnings: readonly string[];
}

/**
 * 最近 N 章的多样性。少于 4 章不给熵（样本太少的熵没有意义），
 * 只给意象重合度——它 2 章就能算。
 */
export function computeNarrativeDiversity(
  chapters: readonly DiversityChapterInput[],
  options: { readonly window?: number } = {},
): NarrativeDiversity {
  const window = Math.max(options.window ?? 10, 2);
  const recent = [...chapters].sort((left, right) => left.chapterNo - right.chapterNo).slice(-window);
  const openings: Record<string, number> = {};
  const hooks: Record<string, number> = {};
  for (const chapter of recent) {
    const opening = OPENING_LABELS[classifyOpening(chapter.body)];
    openings[opening] = (openings[opening] ?? 0) + 1;
    const hook = chapter.hook ?? '';
    if (hook.trim() !== '') {
      const kind = HOOK_LABELS[classifyHook(hook)];
      hooks[kind] = (hooks[kind] ?? 0) + 1;
    }
  }
  const openingEntropy = normalizedEntropy(Object.values(openings), 4);
  const hookEntropy = normalizedEntropy(Object.values(hooks), 4);
  const imagery = recent.map((chapter) => topImagery(chapter.body));
  let overlapTotal = 0;
  let pairs = 0;
  for (let index = 1; index < imagery.length; index += 1) {
    const previous = imagery[index - 1];
    const current = imagery[index];
    if (previous === undefined || current === undefined) continue;
    overlapTotal += jaccard(previous, current);
    pairs += 1;
  }
  const imageryOverlap = pairs === 0 ? 0 : Math.round((overlapTotal / pairs) * 1000) / 1000;

  const warnings: string[] = [];
  if (recent.length >= 4 && openingEntropy < 0.6) {
    const dominant = Object.entries(openings).sort((left, right) => right[1] - left[1])[0];
    warnings.push(
      `最近 ${String(recent.length)} 章开场偏单一${dominant === undefined ? '' : `（${dominant[0]} ${String(dominant[1])} 章）`}，换一种入场方式。`,
    );
  }
  if (Object.keys(hooks).length >= 4 && hookEntropy < 0.6) {
    warnings.push('章末钩子集中在同一类型，读者会提前猜到下一章怎么收。');
  }
  if (imageryOverlap > 0.45) {
    warnings.push(`相邻章的高频意象重合 ${(imageryOverlap * 100).toFixed(0)}%，同一批物象在反复使用。`);
  }
  return {
    chapters: recent.length,
    openingEntropy,
    hookEntropy,
    imageryOverlap,
    openings,
    hooks,
    warnings,
  };
}

export interface CandidateTerms {
  readonly label: string;
  readonly characters: readonly string[];
  readonly places: readonly string[];
  readonly events: readonly string[];
}

export interface CandidateSimilarity {
  readonly pairs: readonly { readonly a: string; readonly b: string; readonly similarity: number }[];
  readonly characters: number;
  readonly places: number;
  readonly events: number;
  /** 候选里最像的一对的相似度：>0.6 就该换角度重跑。 */
  readonly max: number;
}

export interface CandidateSimilarityOptions {
  /**
   * 参与比较的字段（C5）。缺省三个都算；
   * 候选大纲没有「地点」结构化字段时只传 characters+events，
   * 避免空对空恒为 0 的项稀释均值、把真相似压到阈值以下。
   */
  readonly fields?: readonly ('characters' | 'places' | 'events')[];
}

/** 候选大纲两两相似度（D7/C5）：角色名/地点/事件动词三张集合的 Jaccard 均值。 */
export function candidateSimilarity(
  candidates: readonly CandidateTerms[],
  options: CandidateSimilarityOptions = {},
): CandidateSimilarity {
  const fields = options.fields ?? ['characters', 'places', 'events'];
  const uses = (field: 'characters' | 'places' | 'events'): boolean => fields.includes(field);
  if (candidates.length < 2) {
    return { pairs: [], characters: 0, places: 0, events: 0, max: 0 };
  }
  const pairs: { a: string; b: string; similarity: number }[] = [];
  let characters = 0;
  let places = 0;
  let events = 0;
  let count = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const left = candidates[i];
      const right = candidates[j];
      if (left === undefined || right === undefined) continue;
      const c = uses('characters') ? jaccard(left.characters, right.characters) : 0;
      const p = uses('places') ? jaccard(left.places, right.places) : 0;
      const e = uses('events') ? jaccard(left.events, right.events) : 0;
      characters += c;
      places += p;
      events += e;
      count += 1;
      pairs.push({
        a: left.label,
        b: right.label,
        similarity: Math.round(((c + p + e) / fields.length) * 1000) / 1000,
      });
    }
  }
  const round = (value: number): number => (count === 0 ? 0 : Math.round((value / count) * 1000) / 1000);
  return {
    pairs,
    characters: round(characters),
    places: round(places),
    events: round(events),
    max: pairs.length === 0 ? 0 : Math.max(...pairs.map((pair) => pair.similarity)),
  };
}
