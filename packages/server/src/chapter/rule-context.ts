/**
 * 规则校验上下文（`ruleContext`）的构建：把设定圣经与本章章纲喂给确定性检查器。
 *
 * 背景：生产链路此前传的是四个空数组——**规则层一直在跑，但没有任何输入**，
 * 所以「时间线冲突 / 伏笔到期未回收 / 章纲事件缺失」三类确定性检查从未真正生效过
 * （语义一致性另有一条 LLM 检查官，不依赖这里）。
 *
 * 设计原则：**宁可少报，不可误报**。
 * 圣经里的字段是自由文本（"林晚在渡口接到一封没有署名的信"），直接整句当关键词，
 * 正文永远不会逐字出现，结果是每章都报「事件缺失」——作者会立刻学会无视所有检查。
 * 所以这里只接受「像标签的东西」：2–10 个字符、纯中英文数字、不含标点空白。
 * 长句一律跳过；跳过的代价是少一条提示，错的代价是整套检查失去可信度。
 *
 * 人物属性冲突（characterFacts）暂时不自动生成：判定需要「正确值 + 与之冲突的说法」
 * 成对出现，圣经里没有这个结构；硬造 forbiddenPhrases 只会制造误报。
 */
'use strict';

import type {
  ChapterRuleContext,
  ForeshadowRule,
  OutlineEvent,
  TimelineConstraint,
} from '@novel/ai-engine';

/** 2–10 个字符、纯中英文数字：作者写成标签的才当关键词，句子一律跳过。 */
export function extractKeyword(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 2 || trimmed.length > 10) return null;
  return /^[\u3400-\u4dbf\u4e00-\u9fffA-Za-z0-9]+$/u.test(trimmed) ? trimmed : null;
}

export interface RuleBibleSlim {
  readonly foreshadows: readonly {
    readonly id: string;
    readonly label: string;
    readonly setChapterNo: number | null;
    readonly plannedPayoffChapterNo: number | null;
    readonly status: 'open' | 'settled' | 'abandoned';
    readonly confirmed: boolean;
  }[];
  readonly timeline: readonly {
    readonly id: string;
    readonly label: string;
    readonly chapterNo: number | null;
    readonly event: string | null;
  }[];
}

export interface RuleContextInput {
  readonly chapterNo: number;
  readonly bible: RuleBibleSlim | null;
  /** 本章章纲的 `events`（自由 JSON：字符串数组或带 summary/label 的对象数组）。 */
  readonly outlineEvents: unknown;
}

/** 章纲事件 → 关键词事件；拿不到标签型关键词的事件直接丢弃。 */
export function toOutlineEvents(raw: unknown): readonly OutlineEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: OutlineEvent[] = [];
  for (const [index, entry] of raw.entries()) {
    const text =
      typeof entry === 'string'
        ? entry
        : typeof entry === 'object' && entry !== null
          ? [((entry as Record<string, unknown>)['summary']), ((entry as Record<string, unknown>)['label']), ((entry as Record<string, unknown>)['text'])]
              .find((candidate): candidate is string => typeof candidate === 'string') ?? ''
          : '';
    const keyword = extractKeyword(text);
    if (keyword === null) continue;
    out.push({ id: `outline-event-${String(index)}`, summary: text.trim(), keywords: [keyword] });
  }
  return out;
}

/** 圣经 + 章纲 → 规则上下文。纯函数：不读库、不看时钟。 */
export function buildRuleContext(input: RuleContextInput): ChapterRuleContext {
  const foreshadows: ForeshadowRule[] = [];
  const timelineConstraints: TimelineConstraint[] = [];
  if (input.bible !== null) {
    for (const item of input.bible.foreshadows) {
      // 未确认的续写草稿不当既定事实（与注入口径一致）
      if (!item.confirmed || item.status !== 'open') continue;
      // 没有计划回收章 = 没有时间判断依据，交给作者自己记
      if (item.plannedPayoffChapterNo === null) continue;
      const keyword = extractKeyword(item.label);
      if (keyword === null) continue;
      foreshadows.push({
        id: item.id,
        description: item.label,
        keywords: [keyword],
        // 数据里没有单独列「回收时的说法」；留空时「提前回收」不会误报，
        // 只有「到期了、正文提到伏笔但没写回收」会以 warn 提示——这正是我们想要的。
        payoffPhrases: [],
        setupChapter: item.setChapterNo ?? 0,
        plannedPayoffChapter: item.plannedPayoffChapterNo,
      });
    }
    for (const item of input.bible.timeline) {
      // 只约束「还没发生」的事：已经发生过的设定不该挡住后面的章节
      if (item.chapterNo === null || item.chapterNo <= input.chapterNo) continue;
      const text = item.event ?? item.label;
      const keyword = extractKeyword(text);
      if (keyword === null) continue;
      timelineConstraints.push({
        id: item.id,
        description: text.trim(),
        forbiddenPhrases: [keyword],
        notBeforeChapter: item.chapterNo,
      });
    }
  }
  return {
    chapterNo: input.chapterNo,
    // 见文件头：数据里没有「正确值 ↔ 冲突说法」的成对结构，不硬造
    characterFacts: [],
    timelineConstraints,
    foreshadows,
    outlineEvents: toOutlineEvents(input.outlineEvents),
  };
}
