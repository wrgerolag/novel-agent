/**
 * 规则校验上下文构建（纯函数）。
 *
 * 这一层此前在生产链路是四个空数组——检查器一直在跑，但没有输入，
 * 三类确定性检查（时间线冲突 / 伏笔到期未回收 / 章纲事件缺失）从未生效。
 * 收敛时最大的风险是**误报**：自由文本整句当关键词，正文永远对不上，
 * 于是每章都报「事件缺失」，作者很快学会无视所有检查。
 * 所以这里钉的核心是「什么该进、什么必须被丢掉」。
 */
import { describe, expect, it } from 'vitest';
import { buildRuleContext, extractKeyword, toOutlineEvents } from './rule-context';

describe('① 关键词提取：只认标签，不认句子', () => {
  it('2–10 个字符的纯中英文数字才收', () => {
    expect(extractKeyword('第七封信')).toBe('第七封信');
    expect(extractKeyword(' 黑潮 ')).toBe('黑潮');
    expect(extractKeyword('Letter')).toBe('Letter');
    expect(extractKeyword('7号档案')).toBe('7号档案');
  });

  it('句子、标点、空白、超长、太短一律丢', () => {
    expect(extractKeyword('林晚在渡口接到一封没有署名的信')).toBeNull();
    expect(extractKeyword('渡口，夜')).toBeNull();
    expect(extractKeyword('有两 个空格')).toBeNull();
    expect(extractKeyword('单')).toBeNull();
    expect(extractKeyword('')).toBeNull();
    expect(extractKeyword(42)).toBeNull();
    expect(extractKeyword('a'.repeat(11))).toBeNull();
  });
});

describe('② 章纲事件', () => {
  it('字符串与对象两种写法都能取；长句事件被跳过（宁缺勿噪）', () => {
    const events = toOutlineEvents([
      '渡口',
      { summary: '黑潮' },
      { label: '林晚在码头发现那封信其实早就被人拆过' },
      { text: '旧档' },
      123,
    ]);
    expect(events.map((event) => event.keywords[0])).toEqual(['渡口', '黑潮', '旧档']);
  });

  it('events 不是数组时返回空，不抛错（老数据可能是对象）', () => {
    expect(toOutlineEvents({ note: '没有列表' })).toEqual([]);
    expect(toOutlineEvents(null)).toEqual([]);
  });
});

describe('③ 伏笔：只算已确认、仍在进行且有计划回收章的', () => {
  const bible = {
    foreshadows: [
      { id: 'f1', label: '第七封信', setChapterNo: 2, plannedPayoffChapterNo: 9, status: 'open' as const, confirmed: true },
      { id: 'f2', label: '未确认的草稿', setChapterNo: 1, plannedPayoffChapterNo: 5, status: 'open' as const, confirmed: false },
      { id: 'f3', label: '已回收', setChapterNo: 1, plannedPayoffChapterNo: 3, status: 'settled' as const, confirmed: true },
      { id: 'f4', label: '没计划回收', setChapterNo: 1, plannedPayoffChapterNo: null, status: 'open' as const, confirmed: true },
      { id: 'f5', label: '这是一句很长的伏笔描述不会被当成关键词', setChapterNo: 1, plannedPayoffChapterNo: 7, status: 'open' as const, confirmed: true },
    ],
    timeline: [],
  };

  it('四类都被排除，只留下「第七封信」', () => {
    const context = buildRuleContext({ chapterNo: 3, bible, outlineEvents: [] });
    expect(context.foreshadows).toHaveLength(1);
    expect(context.foreshadows[0]).toMatchObject({
      id: 'f1',
      keywords: ['第七封信'],
      setupChapter: 2,
      plannedPayoffChapter: 9,
    });
  });
});

describe('④ 时间线：只约束还没发生的事', () => {
  const bible = {
    foreshadows: [],
    timeline: [
      { id: 't1', label: '渡口认尸', chapterNo: 6, event: '渡口认尸' },
      { id: 't2', label: '已经发生', chapterNo: 2, event: '已经发生' },
      { id: 't3', label: '没有章号', chapterNo: null, event: '没有章号' },
      { id: 't4', label: '一句话很长很长的时间线事实', chapterNo: 8, event: '一句话很长很长的时间线事实' },
    ],
  };

  it('未来章的事实成为「不早于第 N 章」的约束；过去/无章号/长句都不进', () => {
    const context = buildRuleContext({ chapterNo: 3, bible, outlineEvents: [] });
    expect(context.timelineConstraints).toHaveLength(1);
    expect(context.timelineConstraints[0]).toMatchObject({
      id: 't1',
      forbiddenPhrases: ['渡口认尸'],
      notBeforeChapter: 6,
    });
  });
});

describe('⑤ 人物属性不硬造', () => {
  it('characterFacts 恒为空：数据里没有「正确值 ↔ 冲突说法」的成对结构', () => {
    const context = buildRuleContext({ chapterNo: 1, bible: null, outlineEvents: [] });
    expect(context.characterFacts).toEqual([]);
    expect(context).toMatchObject({ chapterNo: 1, outlineEvents: [] });
  });
});
