/**
 * 四维规则层用例（S1-AI-07）：
 * 人物属性冲突 / 时间线冲突 / 伏笔提前或未回收 / 章纲事件缺失；
 * 每类 ≥3 例且至少 1 个应不报的负例；span 用原文切片核对。
 */
import { describe, expect, it } from 'vitest';
import { checkChapterRules, RuleChecker } from './rule-checker';
import type { ChapterRuleContext } from './types';

function context(overrides: Partial<ChapterRuleContext> = {}): ChapterRuleContext {
  return {
    chapterNo: 1,
    characterFacts: [],
    timelineConstraints: [],
    foreshadows: [],
    outlineEvents: [],
    ...overrides,
  };
}

const SHEN = {
  id: 'fact-shen-hand',
  character: '沈砚',
  attribute: '惯用手',
  correctValue: '右手',
  forbiddenPhrases: ['左手使剑', '左手握刀'],
};
const ALING = {
  id: 'fact-aling-hair',
  character: '阿绫',
  attribute: '发色',
  correctValue: '黑发',
  forbiddenPhrases: ['银发'],
};

describe('① 人物属性冲突', () => {
  it('同一句出现「沈砚 + 左手使剑」→ 报错，span 精确', () => {
    const text = '沈砚左手使剑，雨声很大。';
    const report = checkChapterRules(
      text,
      context({ characterFacts: [SHEN], chapterNo: 3 }),
    );
    const issue = report.issues[0];
    expect(issue?.dimension).toBe('character');
    expect(issue?.code).toBe('CHARACTER_ATTRIBUTE_CONFLICT');
    expect(issue?.quote).toBe('左手使剑');
    expect(text.slice(issue?.span[0], issue?.span[1])).toBe('左手使剑');
    expect(issue?.evidence.correctValue).toBe('右手');
  });

  it('另一个角色银发也按同一规则报错', () => {
    const text = '灯下，阿绫站了很久，银发被风吹起。';
    const report = checkChapterRules(
      text,
      context({ characterFacts: [ALING], chapterNo: 4 }),
    );
    expect(report.ok).toBe(false);
    expect(report.issues[0]?.quote).toBe('银发');
  });

  it('负例：说法属于别人，或句中没有人物名 → 不报', () => {
    const other = checkChapterRules(
      '老周左手使剑。沈砚没有回头。',
      context({ characterFacts: [SHEN], chapterNo: 3 }),
    );
    // 人物名与被禁说法不在同一句 → 不报（规则是句级关联）
    expect(other.ok).toBe(true);
    const noName = checkChapterRules(
      '左手使剑的人从雨里走过来。',
      context({ characterFacts: [SHEN], chapterNo: 3 }),
    );
    expect(noName.ok).toBe(true);
  });
});

describe('② 时间线冲突', () => {
  const OLD_LETTER = {
    id: 'tl-old-letter',
    description: '旧信只能在第 5 章后出现',
    forbiddenPhrases: ['旧信'],
    notBeforeChapter: 5,
  };

  it('第 3 章出现旧信 → 报错', () => {
    const text = '他把旧信收进袖中。';
    const report = checkChapterRules(
      text,
      context({ chapterNo: 3, timelineConstraints: [OLD_LETTER] }),
    );
    const issue = report.issues[0];
    expect(issue?.code).toBe('TIMELINE_CONFLICT');
    expect(text.slice(issue?.span[0], issue?.span[1])).toBe('旧信');
  });

  it('晚于上限出现事件 → 报错', () => {
    const text = '她提起雪夜结盟。';
    const report = checkChapterRules(
      text,
      context({
        chapterNo: 12,
        timelineConstraints: [
          {
            id: 'tl-snow-alliance',
            description: '雪夜结盟不能晚于第 10 章出现',
            forbiddenPhrases: ['雪夜结盟'],
            notAfterChapter: 10,
          },
        ],
      }),
    );
    expect(report.issues[0]?.code).toBe('TIMELINE_CONFLICT');
    expect(report.issues[0]?.quote).toBe('雪夜结盟');
  });

  it('负例：第 6 章出现旧信在允许区间 → 不报', () => {
    const report = checkChapterRules(
      '他把旧信收进袖中。',
      context({ chapterNo: 6, timelineConstraints: [OLD_LETTER] }),
    );
    expect(report.ok).toBe(true);
  });
});

describe('③ 伏笔提前 / 未回收', () => {
  const JADE = {
    id: 'fs-jade',
    description: '玉佩的裂纹',
    keywords: ['玉佩'],
    payoffPhrases: ['玉佩碎了'],
    setupChapter: 2,
    plannedPayoffChapter: 10,
  };

  it('第 5 章出现回收短语 → FORESHADOW_EARLY', () => {
    const text = '玉佩碎了。';
    const report = checkChapterRules(
      text,
      context({ chapterNo: 5, foreshadows: [JADE] }),
    );
    const issue = report.issues[0];
    expect(issue?.code).toBe('FORESHADOW_EARLY');
    expect(text.slice(issue?.span[0], issue?.span[1])).toBe('玉佩碎了');
  });

  it('第 10 章提到玉佩但未回收 → FORESHADOW_UNRESOLVED', () => {
    const report = checkChapterRules(
      '他把玉佩按在掌心。',
      context({ chapterNo: 10, foreshadows: [JADE] }),
    );
    expect(report.issues[0]?.code).toBe('FORESHADOW_UNRESOLVED');
    expect(report.issues[0]?.quote).toBe('玉佩');
  });

  it('负例：第 6 章只提玉佩、未到期 → 不报', () => {
    const report = checkChapterRules(
      '他把玉佩按在掌心。',
      context({ chapterNo: 6, foreshadows: [JADE] }),
    );
    expect(report.ok).toBe(true);
  });

  it('负例：第 10 章已回收 → 不报', () => {
    const report = checkChapterRules(
      '玉佩碎了。',
      context({ chapterNo: 10, foreshadows: [JADE] }),
    );
    expect(report.ok).toBe(true);
  });
});

describe('④ 章纲事件缺失', () => {
  const EVENTS = [
    { id: 'e1', summary: '发现旧信', keywords: ['旧信'] },
    { id: 'e2', summary: '遇见阿绫', keywords: ['阿绫'] },
    { id: 'e3', summary: '雨夜追查', keywords: ['追查', '雨夜'] },
  ];

  it('三条事件只落地两条 → 缺一条', () => {
    const report = checkChapterRules(
      '他把旧信收进袖中，阿绫在灯下等他。',
      context({ outlineEvents: EVENTS }),
    );
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0]?.code).toBe('OUTLINE_EVENT_MISSING');
    expect(report.issues[0]?.evidence.eventId).toBe('e3');
    expect(report.issues[0]?.span).toEqual([0, 0]);
  });

  it('负例：三件都落地 → 不报', () => {
    const report = checkChapterRules(
      '他把旧信收进袖中，阿绫在灯下等他，随后两人追查那条线索。',
      context({ outlineEvents: EVENTS }),
    );
    expect(report.ok).toBe(true);
  });

  it('三件都没落地 → 报三条', () => {
    const report = checkChapterRules(
      '雨停了，街上有马车经过。',
      context({ outlineEvents: EVENTS }),
    );
    expect(report.issues).toHaveLength(3);
    expect(report.issues.every((issue) => issue.code === 'OUTLINE_EVENT_MISSING')).toBe(true);
  });
});

describe('组合与排序', () => {
  it('RuleChecker 与纯函数一致；问题按人物→时间线→伏笔→章纲排序', () => {
    const text = '沈砚左手使剑，旧信落在桌上，玉佩碎了。';
    const ctx = context({
      chapterNo: 3,
      characterFacts: [SHEN],
      timelineConstraints: [
        {
          id: 'tl-old-letter',
          description: '旧信只能在第 5 章后出现',
          forbiddenPhrases: ['旧信'],
          notBeforeChapter: 5,
        },
      ],
      foreshadows: [
        {
          id: 'fs-jade',
          description: '玉佩的裂纹',
          keywords: ['玉佩'],
          payoffPhrases: ['玉佩碎了'],
          setupChapter: 2,
          plannedPayoffChapter: 10,
        },
      ],
      outlineEvents: [{ id: 'e1', summary: '发现旧信', keywords: ['不存在的关键词'] }],
    });
    const a = checkChapterRules(text, ctx);
    const b = new RuleChecker().check(text, ctx);
    expect(b.issues).toEqual(a.issues);
    expect(a.issues.map((issue) => issue.dimension)).toEqual([
      'character',
      'timeline',
      'foreshadow',
      'outline',
    ]);
  });
});
