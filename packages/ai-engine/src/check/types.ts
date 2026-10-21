/**
 * 单章一致性校验的类型契约（S1-AI-07 / 架构 §8.4 规则层）。
 *
 * 规则层是**确定性纯函数**，不做 LLM 判定：
 * - 人物属性冲突：同一句里出现人物名 + 被设定禁止的说法；
 * - 时间线冲突：当前章不在允许区间，却出现该事实的关键短语；
 * - 伏笔：提前出现回收短语，或到期后提到伏笔却没有回收短语；
 * - 章纲事件缺失：章纲事件的任一关键词都没在正文出现。
 *
 * 输入是结构化的（由 bible/outline/archive 提供）；规则不猜语义。
 */
'use strict';

export type RuleDimension = 'character' | 'timeline' | 'foreshadow' | 'outline';

export type RuleIssueCode =
  | 'CHARACTER_ATTRIBUTE_CONFLICT'
  | 'TIMELINE_CONFLICT'
  | 'FORESHADOW_EARLY'
  | 'FORESHADOW_UNRESOLVED'
  | 'OUTLINE_EVENT_MISSING';

export interface CharacterFactRule {
  readonly id: string;
  readonly character: string;
  readonly attribute: string;
  /** 正确值，仅用于证据展示（规则用 forbiddenPhrases 判定）。 */
  readonly correctValue: string;
  /** 与设定冲突的说法（同一句内出现人物名 + 该短语 → 命中）。 */
  readonly forbiddenPhrases: readonly string[];
}

export interface TimelineConstraint {
  readonly id: string;
  readonly description: string;
  /** 代表该事实/事件的关键短语。 */
  readonly forbiddenPhrases: readonly string[];
  /** 早于该章出现即冲突（可选）。 */
  readonly notBeforeChapter?: number;
  /** 晚于该章出现即冲突（可选）。 */
  readonly notAfterChapter?: number;
}

export interface ForeshadowRule {
  readonly id: string;
  readonly description: string;
  /** 正文提到该伏笔的关键词。 */
  readonly keywords: readonly string[];
  /** 回收/揭晓时才会出现的短语。 */
  readonly payoffPhrases: readonly string[];
  readonly setupChapter: number;
  readonly plannedPayoffChapter: number;
}

export interface OutlineEvent {
  readonly id: string;
  readonly summary: string;
  /** 任一关键词出现即视为本章事件落地。 */
  readonly keywords: readonly string[];
}

export interface ChapterRuleContext {
  readonly chapterNo: number;
  readonly characterFacts: readonly CharacterFactRule[];
  readonly timelineConstraints: readonly TimelineConstraint[];
  readonly foreshadows: readonly ForeshadowRule[];
  readonly outlineEvents: readonly OutlineEvent[];
}

export interface RuleIssue {
  readonly dimension: RuleDimension;
  readonly code: RuleIssueCode;
  readonly severity: 'error' | 'warn';
  /** 原文 UTF-16 偏移；章纲缺失用 [0,0]。 */
  readonly span: readonly [number, number];
  readonly quote: string;
  readonly message: string;
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface RuleReport {
  readonly ok: boolean;
  readonly issues: readonly RuleIssue[];
}
