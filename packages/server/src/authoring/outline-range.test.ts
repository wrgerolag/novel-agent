/**
 * 章纲范围闸门（2026-11-06 实踩）。
 *
 * 现象：80 万字、目标 200 章的书，生成了 10 章详细纲，第 10 章就写「大结局」——
 * 后面的 190 章没地方落脚，作者要求的字数永远写不满。
 *
 * 修法两层，都要钉住：
 * ① 提示词层：把「本批是全书第几到第几章、全书规划多少章」追加进 system（模板改不掉）；
 * ② 校验层：最后一章出现结局措辞 → 判无效并重问；L1 卷章规模明显不足也判无效。
 */
import { describe, expect, it } from 'vitest';

import type { OutlineChapterInput } from '@novel/storage';

import {
  buildOutlineRangeBlock,
  findFinaleMarker,
  resolvePlannedChapterTotal,
  validateOutlineCandidate,
} from './outline-candidates';
import { forbidFinaleOf } from './outline-job';

function chapter(no: number, title: string, hook: string): OutlineChapterInput {
  return {
    chapterNo: no,
    title,
    events: [`第${String(no)}章事件`],
    infoGain: '读者知道了新线索',
    hook,
    function: '推进',
    wordTarget: 4_000,
  };
}

const volumesParent = (ranges: readonly (readonly [number, number])[]) =>
  ({
    payload: {
      volumes: ranges.map(([from, to], index) => ({
        no: index + 1,
        title: `第${String(index + 1)}卷`,
        coreEvent: '卷事件',
        chapterFrom: from,
        chapterTo: to,
        goal: '卷目标',
      })),
    },
  }) as never;

describe('resolvePlannedChapterTotal', () => {
  it('优先用 L1 卷界：最大 chapterTo 就是全书章数', () => {
    expect(
      resolvePlannedChapterTotal({
        parent: volumesParent([
          [1, 40],
          [41, 200],
        ]),
        lengthTarget: 800_000,
      }),
    ).toBe(200);
  });

  it('没有卷界时按目标字数 / 单章 4000 字折算；都没有则 null', () => {
    expect(resolvePlannedChapterTotal({ parent: null, lengthTarget: 800_000 })).toBe(200);
    expect(resolvePlannedChapterTotal({ parent: null, lengthTarget: null })).toBeNull();
  });
});

describe('buildOutlineRangeBlock', () => {
  it('L2：写明本批范围与全书总量，并禁止把最后一批写成结局', () => {
    const block = buildOutlineRangeBlock({
      level: 'L2',
      startNo: 1,
      count: 10,
      totalChapters: 200,
      lengthTarget: 800_000,
    });
    expect(block).toContain('第 1–10 章');
    expect(block).toContain('只是全书的一段');
    expect(block).toContain('约 200 章');
    expect(block).toContain('禁止在最后一章安排');
  });

  it('L2 续写：起点是已有正文的下一章', () => {
    const block = buildOutlineRangeBlock({
      level: 'L2',
      startNo: 51,
      count: 10,
      totalChapters: 200,
      lengthTarget: null,
    });
    expect(block).toContain('第 51–60 章');
  });

  it('L0 不输出（L0 没有章纲）', () => {
    expect(
      buildOutlineRangeBlock({ level: 'L0', startNo: 1, count: 0, totalChapters: 200, lengthTarget: 800_000 }),
    ).toBe('');
  });

  it('L1：要求卷界覆盖到全书章数', () => {
    const block = buildOutlineRangeBlock({
      level: 'L1',
      startNo: 1,
      count: 0,
      totalChapters: 200,
      lengthTarget: 800_000,
    });
    expect(block).toContain('约 200 章');
    expect(block).toContain('不要把全书写成十来章');
  });

  it('带卷界时给出节奏约束：本卷核心事件不得在本批完成', () => {
    const block = buildOutlineRangeBlock({
      level: 'L2',
      startNo: 1,
      count: 20,
      totalChapters: 200,
      lengthTarget: 800_000,
      volume: {
        no: 1,
        title: '入局',
        chapterFrom: 1,
        chapterTo: 40,
        coreEvent: '被卖入青楼',
        goal: '活下来并摸清规矩',
      },
    });
    expect(block).toContain('第 1 卷《入局》');
    expect(block).toContain('本卷核心事件不得在本批内完成');
    expect(block).toContain('最早在第 40 章附近收束');
    expect(block).toContain('活下来并摸清规矩');
  });

  it('跨卷批次提示下一卷从哪一章才开始', () => {
    const block = buildOutlineRangeBlock({
      level: 'L2',
      startNo: 31,
      count: 20,
      totalChapters: 200,
      lengthTarget: null,
      volume: { no: 1, title: '入局', chapterFrom: 1, chapterTo: 40, coreEvent: '入局', goal: '' },
      crossesInto: { no: 2, title: '脱身', chapterFrom: 41 },
    });
    expect(block).toContain('本批跨入第 2 卷《脱身》');
    expect(block).toContain('从第 41 章起才可进入该卷的事件');
  });
});

describe('findFinaleMarker', () => {
  it('最后一章章名或 hook 写结局会被抓到', () => {
    expect(findFinaleMarker([chapter(1, '开局', '继续'), chapter(10, '大结局', '尘埃落定')])).not.toBeNull();
  });

  it('只看最后一章：中间章提到「终章」之类不影响', () => {
    expect(findFinaleMarker([chapter(1, '终章', '全书完'), chapter(2, '继续', '新的危机')])).toBeNull();
  });
});

describe('validateOutlineCandidate：提前收尾与规模闸门', () => {
  const chapters = [
    chapter(1, '开局', '门外有人'),
    chapter(2, '试探', '身份暴露'),
    chapter(3, '大结局', '全书完'),
  ];

  it('中间批次：最后一章写结局 → 判无效（会被重问）', () => {
    const error = validateOutlineCandidate('L2', {}, chapters, { forbidFinale: true });
    expect(error).toContain('当成了全书结尾');
  });

  it('最后一批：允许收尾', () => {
    expect(validateOutlineCandidate('L2', {}, chapters, { forbidFinale: false })).toBeNull();
  });

  it('分批越界：出现超过本批上界的章号 → 判无效（否则会提前写掉下一批）', () => {
    const error = validateOutlineCandidate(
      'L2',
      {},
      [chapter(1, '开局', '钩子'), chapter(2, '推进', '钩子'), chapter(25, '越界', '钩子')],
      { maxChapterNo: 20 },
    );
    expect(error).toContain('越界');
    expect(error).toContain('第 25 章');
  });

  it('L1 卷章规模不足（10 章对 80 万字）→ 判无效并给出应有的章数', () => {
    const error = validateOutlineCandidate(
      'L1',
      { volumes: [{ no: 1, title: '第一卷', coreEvent: '开局', chapterFrom: 1, chapterTo: 10, goal: '目标' }] },
      [],
      { lengthTarget: 800_000 },
    );
    expect(error).toContain('规模不足');
    expect(error).toContain('约 200 章');
  });

  it('L1 规模达标则不报错', () => {
    expect(
      validateOutlineCandidate(
        'L1',
        { volumes: [{ no: 1, title: '第一卷', coreEvent: '开局', chapterFrom: 1, chapterTo: 200, goal: '目标' }] },
        [],
        { lengthTarget: 800_000 },
      ),
    ).toBeNull();
  });
});

describe('forbidFinaleOf', () => {
  it('结束章号小于全书章数 → 最后一段之前，禁止结局', () => {
    expect(forbidFinaleOf('L2', { minChapterNo: 1, chapterCount: 10, totalChapters: 200 })).toBe(true);
  });

  it('本批正好覆盖到全书最后一章 → 允许结局', () => {
    expect(forbidFinaleOf('L2', { minChapterNo: 191, chapterCount: 10, totalChapters: 200 })).toBe(false);
  });

  it('全书章数未知 → 按「不是最后一段」处理（宁可留钩子）', () => {
    expect(forbidFinaleOf('L2', { minChapterNo: 1, chapterCount: 10, totalChapters: null })).toBe(true);
  });

  it('非 L2 不适用', () => {
    expect(forbidFinaleOf('L1', { minChapterNo: 1, chapterCount: 0, totalChapters: 200 })).toBe(false);
  });
});
