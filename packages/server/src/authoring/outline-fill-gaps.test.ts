/**
 * 章纲补缺的区间规划与提示词块（2026-11-08）。纯函数单测。
 */
import { describe, expect, it } from 'vitest';

import {
  buildNeighborPatchBlock,
  buildOutlineFillGapBlock,
  countOutlineGaps,
  neighborWindowNos,
  parseNeighborPatches,
  planOutlineGaps,
  toAnchor,
  FILL_GAP_BATCH_MAX,
  FILL_GAP_TOTAL_MAX,
} from './outline-fill-gaps';

describe('planOutlineGaps', () => {
  it('用户现场：200 章规划缺 116–120、151–160 → 两段', () => {
    const existing = Array.from({ length: 200 }, (_, index) => index + 1).filter(
      (no) => !((no >= 116 && no <= 120) || (no >= 151 && no <= 160)),
    );
    expect(planOutlineGaps({ existingChapterNos: existing, endNo: 200 })).toEqual([
      { startNo: 116, count: 5 },
      { startNo: 151, count: 10 },
    ]);
  });

  it('没有缺口 → 空数组', () => {
    expect(
      planOutlineGaps({ existingChapterNos: [1, 2, 3], endNo: 3 }),
    ).toEqual([]);
  });

  it('只缺第一章 / 只缺末章都能单独成段', () => {
    expect(planOutlineGaps({ existingChapterNos: [2, 3, 4], endNo: 4 })).toEqual([{ startNo: 1, count: 1 }]);
    expect(planOutlineGaps({ existingChapterNos: [1, 2, 3], endNo: 4 })).toEqual([{ startNo: 4, count: 1 }]);
  });

  it('超过批量上限的缺口切段（20 章一段）', () => {
    const gaps = planOutlineGaps({ existingChapterNos: [], endNo: 45 });
    expect(gaps).toEqual([
      { startNo: 1, count: FILL_GAP_BATCH_MAX },
      { startNo: 21, count: FILL_GAP_BATCH_MAX },
      { startNo: 41, count: 5 },
    ]);
  });

  it('mergeDistance=1：隔着一章的缺口合并成一段（中间已有章不会被覆盖，DO NOTHING）', () => {
    // 缺 116–120、122（121 已有）
    expect(
      planOutlineGaps({
        existingChapterNos: [121, ...Array.from({ length: 115 }, (_, i) => i + 1)],
        endNo: 122,
        mergeDistance: 1,
      }),
    ).toEqual([{ startNo: 116, count: 7 }]);
  });

  it('endNo 早于 startNo 或非法 → 空数组', () => {
    expect(planOutlineGaps({ existingChapterNos: [], endNo: 0 })).toEqual([]);
    expect(planOutlineGaps({ existingChapterNos: [], endNo: Number.NaN })).toEqual([]);
  });
});

describe('countOutlineGaps', () => {
  it('与区间规划口径一致：用户现场共缺 15 章', () => {
    const existing = Array.from({ length: 200 }, (_, index) => index + 1).filter(
      (no) => !((no >= 116 && no <= 120) || (no >= 151 && no <= 160)),
    );
    expect(countOutlineGaps(existing, 200)).toBe(15);
    expect(countOutlineGaps(existing, 200)).toBeLessThanOrEqual(FILL_GAP_TOTAL_MAX);
  });
});

describe('buildOutlineFillGapBlock', () => {
  const block = buildOutlineFillGapBlock({
    startNo: 116,
    count: 5,
    totalChapters: 200,
    theme: '长生与代价',
    centralConflict: '青楼女尊的权力与自由',
    ending: '主角舍长生换自由',
    volume: { no: 2, title: '风起', coreEvent: '夺回身契' },
    before: { chapterNo: 115, title: '宴散', events: ['主角拒绝贵妃'], hook: '帐外来客报出真名' },
    after: { chapterNo: 121, title: '旧巷', events: ['主角夜访旧宅'], hook: '' },
  });

  it('钉死「围绕全书大纲」与区间章号', () => {
    expect(block).toContain('第 116–120 章');
    expect(block).toContain('长生与代价');
    expect(block).toContain('青楼女尊的权力与自由');
    expect(block).toContain('主角舍长生换自由');
    expect(block).toContain('不重不漏');
  });

  it('给出前后章锚点与衔接要求', () => {
    expect(block).toContain('上一章（第 115 章）《宴散》');
    expect(block).toContain('帐外来客报出真名');
    expect(block).toContain('下一章（第 121 章）《旧巷》');
    expect(block).toContain('自然承接上一章的结尾');
    expect(block).toContain('不得抢占或改写下一章已固定的情节');
  });

  it('卷界核心事件不得提前完成', () => {
    expect(block).toContain('第 2 卷《风起》');
    expect(block).toContain('夺回身契');
    expect(block).toContain('不得在本区间内提前完成');
  });

  it('没有前后章（开篇/末尾补缺）时不输出对应锚点行', () => {
    const head = buildOutlineFillGapBlock({
      startNo: 1,
      count: 3,
      totalChapters: 200,
      theme: '主题',
      centralConflict: '冲突',
      ending: '结局',
      volume: null,
      before: null,
      after: { chapterNo: 4, title: '四', events: [], hook: '' },
    });
    // 锚点行形如 `- 上一章（第 115 章）《…》`；衔接要求段落里的泛指不算
    expect(head).not.toContain('上一章（第');
    expect(head).toContain('下一章（第 4 章）');
  });
});

describe('toAnchor', () => {
  it('脏数据跳过、events 截断到 4 条', () => {
    expect(toAnchor(null)).toBeNull();
    expect(toAnchor({ chapterNo: 'x' })).toBeNull();
    const anchor = toAnchor({
      chapterNo: 7,
      title: '第七章',
      events: ['a', 'b', 'c', 'd', 'e', 42],
      hook: '钩子',
    });
    expect(anchor?.events).toHaveLength(4);
    expect(anchor?.hook).toBe('钩子');
  });
});

describe('neighborWindowNos', () => {
  it('用户现场：补 116–120、151–160 → 邻章 115、121、150、161', () => {
    expect(
      neighborWindowNos(
        [
          { startNo: 116, count: 5 },
          { startNo: 151, count: 10 },
        ],
        200,
      ),
    ).toEqual([115, 121, 150, 161]);
  });

  it('开篇补缺没有「前一章」；末章补缺没有「后一章」', () => {
    expect(neighborWindowNos([{ startNo: 1, count: 3 }], 100)).toEqual([4]);
    expect(neighborWindowNos([{ startNo: 98, count: 3 }], 100)).toEqual([97]);
  });
});

describe('parseNeighborPatches', () => {
  const existing = [
    { chapterNo: 115, title: '宴散', events: ['主角拒绝贵妃', '旧仆递信'], hook: '帐外来客报出真名' },
    { chapterNo: 121, title: '旧巷', events: ['主角夜访旧宅'], hook: '墙上有新的刻痕' },
  ];

  it('合格的 hook 修订被接受；只带改动字段', () => {
    const result = parseNeighborPatches({
      raw: [{ chapterNo: 115, hook: '帐外来客报出真名，旧仆在门外倒下', reason: '让第 116 章能接住' }],
      allowedNos: [115],
      existing,
    });
    expect(result.rejected).toEqual([]);
    expect(result.patches).toEqual([
      {
        chapterNo: 115,
        title: null,
        hook: '帐外来客报出真名，旧仆在门外倒下',
        events: null,
        reason: '让第 116 章能接住',
      },
    ]);
  });

  it('窗口外的章（含已有正文的）一律拒绝', () => {
    const result = parseNeighborPatches({
      raw: [{ chapterNo: 121, hook: '改掉', reason: '想改' }],
      allowedNos: [115],
      existing,
    });
    expect(result.patches).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain('不在可微调窗口');
  });

  it('events 必须保留至少一条原事件（否则疑似整章重写）', () => {
    const result = parseNeighborPatches({
      raw: [{ chapterNo: 115, events: ['完全崭新的甲', '完全崭新的乙'], reason: '重写' }],
      allowedNos: [115],
      existing,
    });
    expect(result.patches).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain('没有保留任何原有事件');
  });

  it('events 条数变化超过 1 条、title 超长、hook 空、无实质修改都拒绝', () => {
    const cases: readonly { raw: Record<string, unknown>; reason: string }[] = [
      { raw: { chapterNo: 115, events: ['主角拒绝贵妃', '旧仆递信', '新增甲', '新增乙'], reason: 'x' }, reason: '条数变化' },
      { raw: { chapterNo: 115, title: '一'.repeat(41), reason: 'x' }, reason: 'title' },
      { raw: { chapterNo: 115, hook: '   ', reason: 'x' }, reason: 'hook' },
      { raw: { chapterNo: 115, hook: '帐外来客报出真名', reason: 'x' }, reason: '没有实质修改' },
      { raw: { chapterNo: 115, hook: '新钩子' }, reason: '缺少修订理由' },
    ];
    for (const item of cases) {
      const result = parseNeighborPatches({ raw: [item.raw], allowedNos: [115], existing });
      expect(result.patches, JSON.stringify(item.raw)).toHaveLength(0);
      expect(result.rejected.length).toBeGreaterThan(0);
    }
  });

  it('追加一条衔接事件被接受（保留原事件的合法扩展）', () => {
    const result = parseNeighborPatches({
      raw: [{ chapterNo: 115, events: ['主角拒绝贵妃', '旧仆递信', '门外传来马蹄声'], reason: '接下一章' }],
      allowedNos: [115],
      existing,
    });
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]?.events).toHaveLength(3);
  });

  it('同一章多条修订只取第一条', () => {
    const result = parseNeighborPatches({
      raw: [
        { chapterNo: 115, hook: '第一次改', reason: 'a' },
        { chapterNo: 115, hook: '第二次改', reason: 'b' },
      ],
      allowedNos: [115],
      existing,
    });
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]?.hook).toBe('第一次改');
  });
});

describe('buildNeighborPatchBlock', () => {
  const block = buildNeighborPatchBlock({
    neighbors: [
      { chapterNo: 115, title: '宴散', events: ['主角拒绝贵妃'], hook: '帐外来客报出真名' },
      { chapterNo: 121, title: '旧巷', events: [], hook: '' },
    ],
    startNo: 116,
    endNo: 120,
  });

  it('点名相邻章与现有钩子，并给出 payload.neighbors 输出格式', () => {
    expect(block).toContain('第 115 章《宴散》');
    expect(block).toContain('帐外来客报出真名');
    expect(block).toContain('payload.neighbors');
    expect(block).toContain('已有的其余事件必须原样保留');
  });

  it('没有可微调的相邻章时返回空串', () => {
    expect(buildNeighborPatchBlock({ neighbors: [], startNo: 116, endNo: 120 })).toBe('');
  });
});
