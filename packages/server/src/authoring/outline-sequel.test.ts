/**
 * 续写章号偏移（批次 A）的纯函数口径。
 *
 * 钉住三件事，都是"错了不会报错、只会静默产出错东西"的那类：
 * ① 非续写作品必须与改动前逐字一致（空串），否则所有新书的大纲提示词都会漂；
 * ② 起始章号、未回收线索、原文结尾三项都要进约束块，且各自有长度上限；
 * ③ 章号低于下限的候选必须判无效——因为 `materializeChaptersFromOutline` 是
 *    `ON CONFLICT DO NOTHING`，放行只会得到「任务绿、零新章」。
 */
import { describe, expect, it } from 'vitest';

import {
  SEQUEL_RECAP_MAX_CHARS,
  SEQUEL_THREAD_MAX_CHARS,
  SEQUEL_THREAD_MAX_ITEMS,
  buildSequelBriefBlock,
  validateOutlineCandidate,
  type SequelBrief,
} from './outline-candidates';
import type { OutlineChapterInput } from '@novel/storage';

function chapters(...nos: number[]): OutlineChapterInput[] {
  return nos.map((chapterNo) => ({ chapterNo, title: `第${String(chapterNo)}章`, wordTarget: 4000 }));
}

describe('① 非续写作品不加任何块', () => {
  it('brief 为 null 时空串', () => {
    expect(buildSequelBriefBlock(null)).toBe('');
  });

  it('chapterStartNo = 1（作品还没有正文）时空串', () => {
    const brief: SequelBrief = { chapterStartNo: 1, existingChapterCount: 0 };
    expect(buildSequelBriefBlock(brief)).toBe('');
  });
});

describe('② 续写约束块内容', () => {
  const brief: SequelBrief = {
    chapterStartNo: 47,
    existingChapterCount: 46,
    sourceTitle: '夜航船',
    recap: '沈砚在第四十五章死于渡口的爆炸，警方结案为意外。'.repeat(60),
    openThreads: ['灯笼上刻的字没解释', '阿晚为何认识死者', '第七封信始终没拆开'],
    lastChapterTail: `他终于回头。\n\n${'风把缆绳吹得笔直，江面上只剩那一盏灯。'.repeat(20)}`,
  };

  it('写清「前面是什么」与「从哪章开始」', () => {
    const block = buildSequelBriefBlock(brief);
    expect(block).toContain('【续写约束（必须逐条遵守）】');
    expect(block).toContain('前 46 章是已完成的正文');
    expect(block).toContain('来源《夜航船》');
    expect(block).toContain('章号 1–46 一律不得出现在本次输出里');
    expect(block).toContain('章号从 47 开始连续递增');
  });

  it('前情要点、未回收线索、原文结尾各自成段', () => {
    const block = buildSequelBriefBlock(brief);
    expect(block).toContain('【前情要点】');
    expect(block).toContain('【原文最后一段（文风、时态、人称与语气的唯一基准）】');
    expect(block).toContain('- 灯笼上刻的字没解释');
    expect(block).toContain('这些线索必须在续作里推进或回收');
  });

  it('结尾取「最后 maxChars 字」而不是前 400 字：接的是那一句，不是那一段的开头', () => {
    const block = buildSequelBriefBlock({ ...brief, lastChapterTail: 'A'.repeat(1000) });
    expect(block).toContain(`…${'A'.repeat(400)}`);
    expect(block).not.toContain(`${'A'.repeat(401)}`);
  });

  it('recap 超长被截到上限，线索按条截断且只取前 12 条', () => {
    const block = buildSequelBriefBlock({
      ...brief,
      openThreads: Array.from({ length: 30 }, (_, index) => `线索${String(index + 1)}${'很长'.repeat(200)}`),
    });
    expect(block.length).toBeLessThan(SEQUEL_RECAP_MAX_CHARS + 3_000);
    const lines = block.split('\n').filter((line) => line.startsWith('- 线索'));
    expect(lines).toHaveLength(SEQUEL_THREAD_MAX_ITEMS);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(SEQUEL_THREAD_MAX_CHARS + 3);
  });

  it('没有 recap / 线索 / 结尾时不出现对应空段落', () => {
    const block = buildSequelBriefBlock({ chapterStartNo: 12, existingChapterCount: 11 });
    expect(block).toContain('章号从 12 开始连续递增');
    expect(block).not.toContain('【前情要点】');
    expect(block).not.toContain('【原文留下、尚未回收的线索】');
    expect(block).not.toContain('【原文最后一段');
    // 没有来源书名时不能写出《》空壳
    expect(block).not.toContain('来源《》');
  });
});

describe('③ 章号下限校验', () => {
  const l1Volumes = (ranges: { no: number; chapterFrom: number; chapterTo: number }[]) => ({
    volumes: ranges,
  });

  it('L2 出现低于下限的章号 → 判无效并点名具体章号', () => {
    const message = validateOutlineCandidate('L2', {}, chapters(46, 47, 48), { minChapterNo: 47 });
    expect(message).toContain('章号必须 ≥ 47');
    expect(message).toContain('46');
  });

  it('L2 全部合规 → 通过', () => {
    expect(validateOutlineCandidate('L2', {}, chapters(47, 48, 49), { minChapterNo: 47 })).toBeNull();
  });

  it('下限为 1（新书）时行为与改动前一致：不因起始号报错', () => {
    expect(validateOutlineCandidate('L2', {}, chapters(1, 2, 3), { minChapterNo: 1 })).toBeNull();
    expect(validateOutlineCandidate('L2', {}, chapters(1, 2))).toContain('少于 3 章');
  });

  it('越界章号多于 8 个时点名前 8 个并加「等」，不把错误信息写成一段论文', () => {
    const bad = chapters(...Array.from({ length: 12 }, (_, index) => index + 1));
    const message = validateOutlineCandidate('L2', {}, bad, { minChapterNo: 47 });
    expect(message).toContain('1、2、3、4、5、6、7、8 等');
  });

  it('L1 的卷起始章号同样受约束（卷区间落在原文内会让后续 volume_no 全错）', () => {
    const message = validateOutlineCandidate(
      'L1',
      l1Volumes([{ no: 1, chapterFrom: 41, chapterTo: 60 }, { no: 2, chapterFrom: 61, chapterTo: 80 }]),
      [],
      { minChapterNo: 47 },
    );
    expect(message).toContain('卷起始章号必须 ≥ 47');
    expect(message).toContain('41');
    expect(
      validateOutlineCandidate('L1', l1Volumes([{ no: 1, chapterFrom: 47, chapterTo: 70 }]), [], {
        minChapterNo: 47,
      }),
    ).toBeNull();
  });

  it('L0 不受章号约束（它本来就不输出章节）', () => {
    const payload = {
      genre: '悬疑',
      theme: '记忆',
      centralConflict: '真假档案',
      ending: '焚档',
      pov: '第三人称',
      pacing: '慢热',
      lengthTarget: '100 万字',
      mainCharacters: [{ name: '沈砚', role: '主角', description: '档案员' }],
      worldHook: '记忆可存档',
      sellingPoint: '不可靠叙述',
    };
    expect(validateOutlineCandidate('L0', payload, [], { minChapterNo: 47 })).toBeNull();
  });
});
