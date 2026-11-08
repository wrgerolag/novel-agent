/**
 * 仿写融合方案的纯函数口径（批次 D）。
 *
 * 钉的是"方案会不会白选"这类失效：
 * ① 角色分配必须覆盖每一本参与的书，且只能有一本 style——
 *    否则正文期拿不到唯一文风锚，效果和没有方案一样；
 * ② 模型编出来的 refId 必须丢掉——挂不到书上的角色分配会让检索落空；
 * ③ 被 `ref_count` 截断的书必须点名——不点名作者只会去换模型。
 */
import { describe, expect, it } from 'vitest';

import type { FusionOrientation } from './fusion-plans';
import { fusionDirectiveFor } from '../chapter/fusion-effect';
import type { FusionPlanItem } from '@novel/storage';
import {
  FUSION_ORIENTATIONS,
  FUSION_PLAN_COUNT,
  buildFusionCatalog,
  buildFusionPlanBlock,
  explainFusionExclusions,
  normalizeFusionPrompt,
  parseFusionPlanOutput,
  refsByRole,
  styleAnchorOf,
  validateFusionPlan,
} from './fusion-plans';

const REF_A = '11111111-1111-1111-1111-111111111111';
const REF_B = '22222222-2222-2222-2222-222222222222';
const titleById = new Map([
  [REF_A, '夜航船'],
  [REF_B, '渡口纪事'],
]);

function planOverride(overrides: Partial<FusionPlanItem>): FusionPlanItem {
  return {
    ordinal: 1,
    orientation: 'style',
    name: '以叙述声线为锚',
    oneLiner: '借《夜航船》的文风，换成现代都市设定',
    roles: [
      { refId: REF_A, refTitle: '夜航船', role: 'style', weight: 90 },
      { refId: REF_B, refTitle: '渡口纪事', role: 'structure', weight: 60 },
    ],
    keep: ['第一人称不可靠叙述'],
    avoid: ['原书的船名与码头黑话'],
    transplant: { genre: '都市悬疑', worldRules: ['记忆可交易'], characterFunctions: ['引路人'] },
    readerPromise: '前三章给出一个非答不可的问题',
    differentiators: ['把航运换成数据'],
    recommendedStrength: 'medium',
    riskNotes: ['声线容易滑成模仿腔'],
    ...overrides,
  };
}

function orientationOf(key: string): FusionOrientation {
  const found = FUSION_ORIENTATIONS.find((item) => item.key === key);
  if (found === undefined) throw new Error(`取向定义缺少 ${key}`);
  return found;
}

const styleOrientation = orientationOf('style');

describe('① 取向定义', () => {
  it('三份方案、取向互不相同、锚角色也互不相同', () => {
    expect(FUSION_ORIENTATIONS).toHaveLength(FUSION_PLAN_COUNT);
    expect(FUSION_ORIENTATIONS.map((item) => item.key)).toEqual(['style', 'structure', 'world']);
    expect(new Set(FUSION_ORIENTATIONS.map((item) => item.anchor)).size).toBe(3);
    for (const item of FUSION_ORIENTATIONS) {
      expect(item.directive.length).toBeGreaterThan(20);
      expect(item.label).toBeTruthy();
    }
  });
});

describe('② 书籍目录与提示词', () => {
  it('refId 原样出现在目录里（模型要照抄回来）', () => {
    const catalog = buildFusionCatalog([
      { id: REF_A, title: '夜航船' },
      { id: REF_B, title: '渡口纪事' },
    ]);
    expect(catalog).toContain(`refId=${REF_A} 《夜航船》`);
    expect(catalog.split('\n')).toHaveLength(2);
    expect(buildFusionCatalog([])).toContain('没有可参与的参考书');
  });

  it('提示词去空白并截到上限', () => {
    expect(normalizeFusionPrompt('  写一本航渡题材  ')).toBe('写一本航渡题材');
    expect(normalizeFusionPrompt('长'.repeat(5_000))).toHaveLength(4_000);
    expect(normalizeFusionPrompt(undefined)).toBe('');
  });
});

describe('③ 解析：模型编的书挂不上角色', () => {
  const raw = (roles: unknown): string =>
    JSON.stringify({
      orientation: 'style',
      name: '声线锚',
      oneLiner: '借文风换设定',
      roles,
      keep: ['不可靠叙述', '  ', 123],
      avoid: [],
      transplant: { genre: '都市', worldRules: ['规则一'], characterFunctions: [] },
      readerPromise: 'p',
      differentiators: ['d'],
      recommendedStrength: 'heavy',
      riskNotes: ['r'],
    });

  it('未知 refId / 非法 role / 重复同一本：全部被丢掉或收敛', () => {
    const plan = parseFusionPlanOutput(
      raw([
        { refId: REF_A, refTitle: '别的名字', role: 'style', weight: 90 },
        { refId: '99999999-9999-9999-9999-999999999999', role: 'world', weight: 10 },
        { refId: REF_B, role: 'nonsense', weight: 40 },
        { refId: REF_A, role: 'structure', weight: 80 },
      ]),
      { ordinal: 2, orientation: 'style', expectedRefIds: [REF_A, REF_B], titleById },
    );
    // ordinal 由调用方填，不信模型自己的编号
    expect(plan.ordinal).toBe(2);
    // refTitle 用库里的书名，不信模型写的
    expect(plan.roles).toEqual([{ refId: REF_A, refTitle: '夜航船', role: 'style', weight: 90 }]);
    expect(plan.keep).toEqual(['不可靠叙述']);
    expect(plan.recommendedStrength).toBe('heavy');
  });

  it('weight 夹到 0–100、非法值回落 50；strength 非法回落 medium', () => {
    const plan = parseFusionPlanOutput(
      raw([
        { refId: REF_A, role: 'style', weight: 999 },
        { refId: REF_B, role: 'world', weight: 'x' },
      ]),
      { ordinal: 1, orientation: 'style', expectedRefIds: [REF_A, REF_B], titleById },
    );
    expect(plan.roles.map((role) => role.weight)).toEqual([100, 50]);
    const bad = parseFusionPlanOutput(
      raw([{ refId: REF_A, role: 'style', weight: 1 }]).replace('"heavy"', '"ultra"'),
      { ordinal: 1, orientation: 'style', expectedRefIds: [REF_A], titleById },
    );
    expect(bad.recommendedStrength).toBe('medium');
  });

  it('围栏与截断分别报对：截断要说 max_tokens，不能报成语法错', () => {
    const fenced = parseFusionPlanOutput(
      '这是结果：\n```json\n' + raw([{ refId: REF_A, role: 'style', weight: 60 }]) + '\n```\n以上',
      { ordinal: 1, orientation: 'style', expectedRefIds: [REF_A], titleById },
    );
    expect(fenced.roles).toHaveLength(1);
    expect(() =>
      parseFusionPlanOutput('{"roles":[', {
        ordinal: 1,
        orientation: 'style',
        expectedRefIds: [REF_A],
        titleById,
        finishReason: 'length',
      }),
    ).toThrow(/max_tokens/u);
    expect(() =>
      parseFusionPlanOutput('{"roles":', { ordinal: 1, orientation: 'style', expectedRefIds: [REF_A], titleById }),
    ).toThrow(/不是/u);
  });
});

describe('④ 校验：白选方案的三种形态', () => {
  it('正常方案通过', () => {
    expect(validateFusionPlan(planOverride({}), [REF_A, REF_B], styleOrientation, { titleById })).toBeNull();
  });

  it('取向漂移判无效（三案必须各不相同）', () => {
    const message = validateFusionPlan(planOverride({ orientation: 'world' }), [REF_A], styleOrientation, {
      titleById,
    });
    expect(message).toContain('取向漂移');
  });

  it('漏一本书没分配角色 → 点名书名', () => {
    const message = validateFusionPlan(
      planOverride({ roles: [{ refId: REF_A, refTitle: '夜航船', role: 'style', weight: 90 }] }),
      [REF_A, REF_B],
      styleOrientation,
      { titleById },
    );
    expect(message).toContain('漏了 1 本');
    expect(message).toContain('《渡口纪事》');
  });

  it('没有 style / 两本 style 都判无效（文风锚必须唯一）', () => {
    const noStyle = validateFusionPlan(
      planOverride({ roles: [{ refId: REF_A, refTitle: '夜航船', role: 'structure', weight: 90 }] }),
      [REF_A],
      styleOrientation,
      { titleById },
    );
    expect(noStyle).toContain('style');
    const twoStyle = validateFusionPlan(
      planOverride({
        roles: [
          { refId: REF_A, refTitle: '夜航船', role: 'style', weight: 90 },
          { refId: REF_B, refTitle: '渡口纪事', role: 'style', weight: 80 },
        ],
      }),
      [REF_A, REF_B],
      styleOrientation,
      { titleById },
    );
    expect(twoStyle).toContain('只能有一个');
  });

  it('整份英文方案判无效；中英混排（专有名词）不误杀', () => {
    const english = validateFusionPlan(
      planOverride({
        name: 'Voice anchor only',
        oneLiner: 'Borrow the voice of the book and rebuild its world somewhere else entirely.',
        keep: ['unreliable first person narration'],
        avoid: ['the original ship names and dock slang'],
      }),
      [REF_A, REF_B],
      styleOrientation,
      { titleById },
    );
    expect(english).toContain('英文输出');
    const mixed = validateFusionPlan(
      planOverride({ oneLiner: '借《Grimp》的声线，换成渡口题材' }),
      [REF_A, REF_B],
      styleOrientation,
      { titleById },
    );
    expect(mixed).toBeNull();
  });

  it('缺 oneLiner 判无效（界面上会出现一张空白卡片）', () => {
    expect(validateFusionPlan(planOverride({ oneLiner: '' }), [REF_A, REF_B], styleOrientation, { titleById })).toContain(
      'oneLiner',
    );
  });
});

describe('⑤ 生效链的读取入口', () => {
  it('styleAnchorOf 只认 style；refsByRole 按权重降序', () => {
    expect(styleAnchorOf(planOverride({}))?.refId).toBe(REF_A);
    expect(styleAnchorOf(null)).toBeNull();
    expect(styleAnchorOf(planOverride({ roles: [{ refId: REF_B, refTitle: '渡口纪事', role: 'tone', weight: 30 }] }))).toBeNull();
    const ordered = refsByRole(
      planOverride({
        roles: [
          { refId: REF_A, refTitle: '夜航船', role: 'structure', weight: 40 },
          { refId: REF_B, refTitle: '渡口纪事', role: 'world', weight: 90 },
          { refId: REF_A, refTitle: '夜航船', role: 'style', weight: 99 },
        ],
      }),
      ['structure', 'world'],
    );
    expect(ordered.map((item) => item.refId)).toEqual([REF_B, REF_A]);
  });

  it('无方案时两块都是空串（新书路径逐字不变）', () => {
    expect(buildFusionPlanBlock(null)).toBe('');
    expect(fusionDirectiveFor(null)).toBe('');
  });

  it('方案块含角色/借鉴/避开与"只到维度"的边界', () => {
    const block = buildFusionPlanBlock(planOverride({}));
    expect(block).toContain('【融合方案');
    expect(block).toContain('文风｜《夜航船》｜权重 90');
    expect(block).toContain('要借鉴的维度：第一人称不可靠叙述');
    expect(block).toContain('必须避开原书的：原书的船名与码头黑话');
    expect(block).toContain('移植的世界规则：记忆可交易');
    expect(block).toContain('不得照搬原书情节、专名、标志性桥段或整段原句');
  });

  it('正文期指令只留最要紧的三条，且 avoid 最多 4 条', () => {
    const directive = fusionDirectiveFor(
      planOverride({
        avoid: ['一', '二', '三', '四', '五', '六'],
      }),
    );
    expect(directive).toContain('本章文风向《夜航船》靠拢');
    expect(directive).toContain('结构与规则取自');
    expect(directive).toContain('一；二；三；四');
    expect(directive).not.toContain('五；六');
  });
});

describe('⑥ 截断必须点名', () => {
  const refs = [
    { id: REF_A, title: '夜航船', status: 'ready', participate: true },
    { id: REF_B, title: '渡口纪事', status: 'ready', participate: true },
    { id: '33333333-3333-3333-3333-333333333333', title: '旧港', status: 'parsing', participate: true },
    { id: '44444444-4444-4444-4444-444444444444', title: '关掉的书', status: 'ready', participate: false },
  ];

  it('三种被排除的原因都各归各位', () => {
    const excluded = explainFusionExclusions(refs, [REF_A], 1);
    expect(excluded.map((item) => item.reason)).toEqual(['over_ref_count', 'not_ready', 'not_participating']);
    expect(excluded[0]?.title).toBe('渡口纪事');
    expect(excluded.find((item) => item.reason === 'over_ref_count')?.hint).toContain('上限 1 本');
    expect(excluded.find((item) => item.reason === 'not_ready')?.hint).toContain('解析');
  });

  it('实际参与集合没有被截时返回空（不制造假警报）', () => {
    expect(explainFusionExclusions(refs.slice(0, 2), [REF_A, REF_B], 3)).toEqual([]);
  });
});
