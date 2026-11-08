/**
 * 大纲候选纯函数：策略选择、参考书摘要、模型输出解析/校验、L2 章数推导。
 * 不碰数据库与模型；真库链路见 outline-candidates.integration.test.ts。
 */
import { describe, expect, it } from 'vitest';
import {
  buildParentOutlineText,
  buildReferenceDigest,
  buildReferenceExcerpts,
  candidateMaxTokens,
  normalizeOutlineChapters,
  parseOutlineCandidateOutput,
  pickOutlineAngles,
  resolveCandidateChapterCount,
  validateOutlineCandidate,
} from './outline-candidates';

const L0 = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '档案员追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '慢热',
  lengthTarget: '80 万字',
  mainCharacters: ['林晚', '周沉'],
  worldHook: '记忆可以实体化存档',
  sellingPoint: '档案员视角的悬疑',
};

describe('大纲候选纯函数', () => {
  it('按数量取不同结构策略，2–5 封顶', () => {
    const three = pickOutlineAngles(3);
    expect(three).toHaveLength(3);
    expect(new Set(three.map((item) => item.label)).size).toBe(3);
    expect(pickOutlineAngles(1)).toHaveLength(2);
    expect(pickOutlineAngles(99)).toHaveLength(5);
  });

  it('参考书摘要包含书名、梗概、人物与世界规则，并受长度上限约束', () => {
    const digest = buildReferenceDigest([
      {
        refTitle: '参考书甲',
        plotSummary: '一个档案员追查被机构篡改的记忆。',
        characters: [{ name: '林晚', role: '主角', identity: '档案员' }],
        world: [{ name: '档案馆', rule: '记忆可以实体化存档' }],
        styleFeatures: ['短句', '冷峻'],
      },
    ]);
    expect(digest).toContain('参考书甲');
    expect(digest).toContain('档案员');
    expect(digest).toContain('档案馆');
    expect(digest).toContain('短句');
    expect(buildReferenceDigest([], 100)).toContain('未挂载');
    expect(buildReferenceDigest([
      {
        refTitle: '长书',
        plotSummary: '很长'.repeat(1000),
        characters: [],
        world: [],
        styleFeatures: [],
      },
    ], 120).length).toBeLessThanOrEqual(122);
  });

  it('参考片段为空时给出明确占位，不伪造内容', () => {
    expect(buildReferenceExcerpts([])).toBe('（无）');
    expect(buildReferenceExcerpts([{ refTitle: '甲', content: '一段参考' }])).toContain('一段参考');
  });

  it('上级大纲转成可读 JSON，空上级给“无”', () => {
    expect(buildParentOutlineText(null)).toBe('（无）');
    const text = buildParentOutlineText({
      id: 'o1',
      workId: 'w1',
      level: 'L0',
      version: 1,
      status: 'confirmed',
      parentId: null,
      payload: { theme: '记忆' },
      confirmedAt: null,
      invalidatedReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      chapters: [],
      nextChapterCursor: null,
    });
    expect(text).toContain('记忆');
  });

  it('解析模型输出：支持围栏、排序章号、丢掉非法章号', () => {
    const parsed = parseOutlineCandidateOutput(
      '```json\n{"payload":{"volumes":[{"no":1}]},"chapters":[{"chapterNo":2},{"chapterNo":0},{"chapterNo":1}]}\n```',
    );
    expect(parsed.payload?.['volumes']).toHaveLength(1);
    expect(parsed.chapters.map((item) => item.chapterNo)).toEqual([1, 2]);
    expect(normalizeOutlineChapters([{ chapterNo: 3 }, { chapterNo: 'x' }])).toHaveLength(1);
  });

  it('模型给的字数不守口径时按项目统一值落库（实测出现过 250）', () => {
    expect(normalizeOutlineChapters([{ chapterNo: 1, wordTarget: 250 }])[0]?.wordTarget).toBe(4000);
    // 缺失也补统一口径，好让界面、正文生成与输出预留拿到同一个数
    expect(normalizeOutlineChapters([{ chapterNo: 1 }])[0]?.wordTarget).toBe(4000);
    // 合理区间内不覆盖：作者/模型写的 2500 字保留
    expect(normalizeOutlineChapters([{ chapterNo: 1, wordTarget: 2500 }])[0]?.wordTarget).toBe(2500);
    // 荒谬的大值同样回落，避免一章 90 万字把预算吃光
    expect(normalizeOutlineChapters([{ chapterNo: 1, wordTarget: 900000 }])[0]?.wordTarget).toBe(4000);
  });

  it('英文候选判无效（实测 L0 出过整份英文：theme/ending/worldHook 全英文）', () => {
    const englishPayload = {
      genre: 'Xianxia / Cultivation',
      theme: 'The Fragility of Strength: A weak body meets the infinite abyss',
      centralConflict: 'The protagonist accepts a dangerous legacy rather than surrender autonomy',
      ending: 'Open-ended mid-point cliffhanger',
      pov: 'Third person limited',
      pacing: 'Slow burn with sudden escalation',
      lengthTarget: '800000 characters',
      mainCharacters: ['Li Ming', 'Su Qingxue'],
      worldHook: 'A world where women are naturally stronger and hold political power',
      sellingPoint: 'Underdog cultivation with a matriarchal twist',
    };
    const reason = validateOutlineCandidate('L0', englishPayload, []);
    expect(reason).toContain('英文输出');
    expect(reason).toContain('只做中文写作');
  });

  it('中英混排不误杀：出现汉字就通过（人名/术语用拉丁是正常写法）', () => {
    const mixed = {
      genre: '玄幻',
      theme: '力量与代价的拉扯',
      centralConflict: 'Li Ming 必须在失去 autonomy 与失去记忆之间选一个',
      ending: '开放式收尾',
      pov: '第三人称限知',
      pacing: '慢热但每章有钩子',
      lengthTarget: '80 万字',
      mainCharacters: ['Li Ming', '林晚'],
      worldHook: '记忆可以实体化存档',
      sellingPoint: '档案员视角的悬疑',
    };
    expect(validateOutlineCandidate('L0', mixed, [])).toBeNull();
  });

  it('字数不守口径的候选不会污染库：normalizeOutlineChapters 已归一，validate 只管结构', () => {
    const chapters = normalizeOutlineChapters([
      { chapterNo: 1, title: '雨停之后', wordTarget: 250 },
      { chapterNo: 2, title: '匿名档案', wordTarget: 5000 },
    ]);
    expect(chapters[0]?.wordTarget).toBe(4000);
    expect(chapters[1]?.wordTarget).toBe(5000);
  });

  it('L0 缺字段、L1 缺 volumes、L2 章数过少/重复都判无效', () => {
    expect(validateOutlineCandidate('L0', L0, [])).toBeNull();
    expect(validateOutlineCandidate('L0', { genre: '悬疑' }, [])).toContain('theme');
    expect(validateOutlineCandidate('L1', { volumes: [] }, [])).toContain('volumes');
    expect(validateOutlineCandidate('L2', {}, [])).toContain('没有可用章节');
    expect(
      validateOutlineCandidate('L2', {}, [
        { chapterNo: 1 },
        { chapterNo: 1 },
        { chapterNo: 2 },
      ]),
    ).toContain('重复');
  });

  it('L2 章数按 L1 卷界求和，缺数据回落到 20；全书章数不再截到 30（分批生成）', () => {
    const parent = {
      id: 'l1',
      workId: 'w1',
      level: 'L1' as const,
      version: 1,
      status: 'confirmed' as const,
      parentId: 'l0',
      payload: { volumes: [{ chapterFrom: 1, chapterTo: 12 }, { chapterFrom: 13, chapterTo: 24 }] },
      confirmedAt: null,
      invalidatedReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      chapters: [],
      nextChapterCursor: null,
    };
    expect(resolveCandidateChapterCount('L2', parent)).toBe(24);
    expect(resolveCandidateChapterCount('L2', null)).toBe(20);
    expect(resolveCandidateChapterCount('L1', parent)).toBe(0);
    // 200 章的全书章纲：以前被截成 30 章，后面的进度只能靠正文即兴发挥
    expect(
      resolveCandidateChapterCount('L2', {
        ...parent,
        payload: { volumes: [{ chapterFrom: 1, chapterTo: 200 }] },
      }),
    ).toBe(200);
    expect(candidateMaxTokens('L2', 32_000)).toBe(9_000);
    expect(candidateMaxTokens('L1', 32_000)).toBe(5_000);
    // L0 十段 + 角色/世界观，1800 实测会被截断（2026-11-03），这里钉住放宽后的值
    expect(candidateMaxTokens('L0', 32_000)).toBe(3_200);
    expect(candidateMaxTokens('L0', 1_000)).toBeGreaterThanOrEqual(600);
  });

  it('finish_reason=length 时把「截断」说清楚，不冒充 JSON 语法错', () => {
    // 与真实截断一致：最后一个 `}` 关的是内层对象，外层数组没闭合
    const truncated = '{"payload":{"genre":"悬疑"},"chapters":[{"chapterNo":1}';
    let caught: unknown;
    try {
      parseOutlineCandidateOutput(truncated, { finishReason: 'length', maxTokens: 3_200 });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toContain('被截断');
    expect((caught as Error).message).toContain('max_tokens=3200');
  });

  it('真的语法错（未截断）仍然报「不是合法 JSON」', () => {
    let caught: unknown;
    try {
      parseOutlineCandidateOutput('{"payload":{"genre":悬疑}}', { finishReason: 'stop', maxTokens: 3_200 });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toContain('不是合法 JSON');
  });
});