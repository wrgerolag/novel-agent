/**
 * 单章规则层（S1-AI-07）：四维确定性规则 + 精确 span。
 *
 * 句级关联只用于「人物属性冲突」：人物名与被禁说法必须在同一句；
 * 时间线/伏笔/章纲按全文关键词判定。全部规则不依赖 LLM。
 */
'use strict';

import { countCjk } from '../style/metrics';
import type {
  ChapterRuleContext,
  RuleIssue,
  RuleReport,
} from './types';

interface SentenceSpan {
  readonly text: string;
  readonly start: number;
}

function splitSentenceSpans(text: string): SentenceSpan[] {
  const out: SentenceSpan[] = [];
  let start = 0;

  const flush = (end: number): void => {
    const raw = text.slice(start, end);
    const leading = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (trimmed !== '' && countCjk(trimmed) > 0) {
      out.push({ text: trimmed, start: start + leading });
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '\n') {
      flush(i);
      start = i + 1;
      continue;
    }
    if ('。！？!?…'.includes(ch)) {
      let end = i + 1;
      const next = text[i + 1];
      if (next === '”' || next === '」' || next === '’' || next === '』') {
        end += 1;
        i += 1;
      }
      flush(end);
      start = end;
    }
  }
  flush(text.length);
  return out;
}

function findFirstPhrase(
  text: string,
  phrases: readonly string[],
): { phrase: string; start: number; end: number } | null {
  let best: { phrase: string; start: number; end: number } | null = null;
  for (const phrase of phrases) {
    if (phrase === '') continue;
    const index = text.indexOf(phrase);
    if (index < 0) continue;
    if (best === null || index < best.start) {
      best = { phrase, start: index, end: index + phrase.length };
    }
  }
  return best;
}

const DIMENSION_ORDER: Readonly<Record<RuleIssue['dimension'], number>> = {
  character: 0,
  timeline: 1,
  foreshadow: 2,
  outline: 3,
};

function pushUnique(issues: RuleIssue[], issue: RuleIssue, seen: Set<string>): void {
  const key = `${issue.code}:${String(issue.span[0])}:${String(issue.span[1])}:${issue.quote}`;
  if (seen.has(key)) return;
  seen.add(key);
  issues.push(issue);
}

/** 跑四维规则；空上下文 = 全通过。 */
export function checkChapterRules(text: string, context: ChapterRuleContext): RuleReport {
  const issues: RuleIssue[] = [];
  const seen = new Set<string>();
  const sentences = splitSentenceSpans(text);

  // ① 人物属性冲突：同一句出现人物名 + 被禁说法
  for (const fact of context.characterFacts) {
    for (const sentence of sentences) {
      if (!sentence.text.includes(fact.character)) continue;
      for (const phrase of fact.forbiddenPhrases) {
        const index = sentence.text.indexOf(phrase);
        if (index < 0) continue;
        pushUnique(
          issues,
          {
            dimension: 'character',
            code: 'CHARACTER_ATTRIBUTE_CONFLICT',
            severity: 'error',
            span: [sentence.start + index, sentence.start + index + phrase.length],
            quote: phrase,
            message: `${fact.character}的${fact.attribute}与设定冲突（应为${fact.correctValue}）`,
            evidence: {
              ruleId: fact.id,
              character: fact.character,
              attribute: fact.attribute,
              correctValue: fact.correctValue,
              phrase,
            },
          },
          seen,
        );
      }
    }
  }

  // ② 时间线冲突：当前章不在允许区间，却出现该事实短语
  for (const constraint of context.timelineConstraints) {
    const tooEarly =
      constraint.notBeforeChapter !== undefined &&
      context.chapterNo < constraint.notBeforeChapter;
    const tooLate =
      constraint.notAfterChapter !== undefined &&
      context.chapterNo > constraint.notAfterChapter;
    if (!tooEarly && !tooLate) continue;
    const hit = findFirstPhrase(text, constraint.forbiddenPhrases);
    if (hit === null) continue;
    pushUnique(
      issues,
      {
        dimension: 'timeline',
        code: 'TIMELINE_CONFLICT',
        severity: 'error',
        span: [hit.start, hit.end],
        quote: hit.phrase,
        message: `${constraint.description}（第 ${String(context.chapterNo)} 章不在允许区间）`,
        evidence: {
          ruleId: constraint.id,
          chapterNo: context.chapterNo,
          notBeforeChapter: constraint.notBeforeChapter ?? null,
          notAfterChapter: constraint.notAfterChapter ?? null,
          phrase: hit.phrase,
        },
      },
      seen,
    );
  }

  // ③ 伏笔：提前回收 / 到期提到但未回收
  for (const foreshadow of context.foreshadows) {
    const payoff = findFirstPhrase(text, foreshadow.payoffPhrases);
    const keyword = findFirstPhrase(text, foreshadow.keywords);

    if (context.chapterNo < foreshadow.plannedPayoffChapter && payoff !== null) {
      pushUnique(
        issues,
        {
          dimension: 'foreshadow',
          code: 'FORESHADOW_EARLY',
          severity: 'error',
          span: [payoff.start, payoff.end],
          quote: payoff.phrase,
          message: `伏笔「${foreshadow.description}」提前回收（计划第 ${String(foreshadow.plannedPayoffChapter)} 章）`,
          evidence: {
            ruleId: foreshadow.id,
            chapterNo: context.chapterNo,
            setupChapter: foreshadow.setupChapter,
            plannedPayoffChapter: foreshadow.plannedPayoffChapter,
            phrase: payoff.phrase,
          },
        },
        seen,
      );
    }

    if (
      context.chapterNo >= foreshadow.plannedPayoffChapter &&
      payoff === null &&
      keyword !== null
    ) {
      pushUnique(
        issues,
        {
          dimension: 'foreshadow',
          code: 'FORESHADOW_UNRESOLVED',
          severity: 'warn',
          span: [keyword.start, keyword.end],
          quote: keyword.phrase,
          message: `伏笔「${foreshadow.description}」已到期但本章未回收`,
          evidence: {
            ruleId: foreshadow.id,
            chapterNo: context.chapterNo,
            setupChapter: foreshadow.setupChapter,
            plannedPayoffChapter: foreshadow.plannedPayoffChapter,
            phrase: keyword.phrase,
          },
        },
        seen,
      );
    }
  }

  // ④ 章纲事件缺失：任一关键词都未出现
  for (const event of context.outlineEvents) {
    if (event.keywords.length === 0) continue;
    if (event.keywords.some((keyword) => keyword !== '' && text.includes(keyword))) continue;
    issues.push({
      dimension: 'outline',
      code: 'OUTLINE_EVENT_MISSING',
      severity: 'warn',
      span: [0, 0],
      quote: '',
      message: `章纲事件缺失：${event.summary}`,
      evidence: {
        eventId: event.id,
        summary: event.summary,
        keywords: event.keywords,
      },
    });
  }

  issues.sort(
    (a, b) =>
      DIMENSION_ORDER[a.dimension] - DIMENSION_ORDER[b.dimension] ||
      a.span[0] - b.span[0] ||
      a.span[1] - b.span[1],
  );
  return { ok: issues.length === 0, issues };
}

export class RuleChecker {
  check(text: string, context: ChapterRuleContext): RuleReport {
    return checkChapterRules(text, context);
  }
}
