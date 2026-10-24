// @vitest-environment node
/**
 * 批次 6.3：段落 ↔ 章纲对齐。
 *
 * 这些断言钉住的是「宁少勿滥」的口径：能对上才挂，对不上就 null；
 * 顺序不能被文本相似度打乱（单调分段），否则批注会挂错段。
 */
import { describe, expect, it } from 'vitest';

import { alignParagraphs, anchorForRange, outlineEvents } from './outline-alignment';

const EVENTS = [
  { index: 0, text: '林晚在档案室发现被篡改的卷宗' },
  { index: 1, text: '周沉承认自己删除了索引卡' },
  { index: 2, text: '两人在天台对峙，林晚交出钥匙' },
];

describe('outlineEvents', () => {
  it('字符串数组原样转成有序事件', () => {
    expect(outlineEvents(['甲事件', '乙事件']).map((event) => event.text)).toEqual(['甲事件', '乙事件']);
  });

  it('对象数组取 text/event/description，空项丢弃但序号保持连续', () => {
    const events = outlineEvents([{ text: '甲' }, { description: '乙' }, '', null, { event: '丙' }]);
    expect(events.map((event) => event.text)).toEqual(['甲', '乙', '丙']);
    expect(events.map((event) => event.index)).toEqual([0, 1, 2]);
  });

  it('非数组返回空', () => {
    expect(outlineEvents(undefined)).toEqual([]);
    expect(outlineEvents({ text: '甲' })).toEqual([]);
  });
});

describe('alignParagraphs', () => {
  it('六段按内容分到三条事件上', () => {
    const paragraphs = [
      '林晚推开档案室的门，卷宗摊在桌上，页码被篡改过。',
      '她翻到第三页，发现被篡改的卷宗编号对不上。',
      '周沉在走廊尽头承认，索引卡是他删除的。',
      '他说删除索引卡只是想拖时间。',
      '天台上风很大，林晚把钥匙放在两人中间。',
      '对峙到最后，她交出钥匙，转身下楼。',
    ];
    const anchors = alignParagraphs(paragraphs, EVENTS);
    expect(anchors.map((anchor) => anchor.eventIndex)).toEqual([0, 0, 1, 1, 2, 2]);
    expect(anchors[0]?.confidence).toBe('high');
  });

  it('顺序错位时保持单调，不会把后面的段落挂到前面的事件上', () => {
    const paragraphs = [
      '天台对峙，她交出钥匙。',
      '档案室里的卷宗被篡改。',
    ];
    const anchors = alignParagraphs(paragraphs, EVENTS);
    const assigned = anchors.filter((anchor) => anchor.eventIndex !== null);
    for (let i = 1; i < assigned.length; i += 1) {
      expect(assigned[i]!.eventIndex as number).toBeGreaterThanOrEqual(assigned[i - 1]!.eventIndex as number);
    }
  });

  it('与章纲毫无字面交集时一律不给归属', () => {
    const anchors = alignParagraphs(['今天天气不错，适合散步。', '他打了个哈欠。'], EVENTS);
    expect(anchors.every((anchor) => anchor.eventIndex === null)).toBe(true);
    expect(anchors.every((anchor) => anchor.confidence === 'low')).toBe(true);
  });

  it('章纲为空时全部为 null', () => {
    const anchors = alignParagraphs(['任意一段。'], []);
    expect(anchors).toEqual([
      { paragraphIndex: 0, eventIndex: null, score: 0, margin: 0, confidence: 'low' },
    ]);
  });

  it('段落少于事件时序号仍然非递减且不越界', () => {
    const anchors = alignParagraphs(['周沉承认删除索引卡。'], EVENTS);
    const only = anchors[0]?.eventIndex;
    expect(only).not.toBeNull();
    expect(only).toBeGreaterThanOrEqual(0);
    expect(only).toBeLessThan(EVENTS.length);
  });

  it('事件文案重复时不会因降权而全体失配（至少给出归属）', () => {
    const events = [
      { index: 0, text: '林晚查看卷宗' },
      { index: 1, text: '林晚查看卷宗' },
    ];
    const anchors = alignParagraphs(['林晚查看卷宗，发现缺页。'], events);
    expect(anchors[0]?.eventIndex).not.toBeNull();
  });
});

describe('anchorForRange', () => {
  const anchors = alignParagraphs(
    [
      '档案室的卷宗被篡改。',
      '周沉承认删除索引卡。',
      '她交出钥匙。',
    ],
    EVENTS,
  );

  it('单段落在一条事件上给 event', () => {
    expect(anchorForRange(anchors, 0, 1)).toMatchObject({ kind: 'event', from: 0, to: 0 });
  });

  it('跨两条事件给 span，置信度取最弱', () => {
    const anchor = anchorForRange(anchors, 0, 2);
    expect(anchor.kind).toBe('span');
    expect(anchor.from).toBe(0);
    expect(anchor.to).toBe(1);
  });

  it('全为空归属时给 none', () => {
    expect(anchorForRange(alignParagraphs(['无关段落。'], EVENTS), 0, 1).kind).toBe('none');
  });
});
