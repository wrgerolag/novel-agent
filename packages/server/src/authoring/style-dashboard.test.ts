/**
 * 文风仪表盘聚合（P0-1 / P1-4 / P1-5）纯函数约束测试。
 *
 * 不启真库：四套旋钮的组合态、冲突检测、avoid 静默兜底都能在这里穷举。
 * 重点钉住「只显示一半」这类不会报错但会误导作者的口径错误。
 */
import { describe, expect, it } from 'vitest';

import type { FusionPlanItem } from '@novel/storage';

import { buildStyleDashboard, type StyleDashboardInput } from './style-dashboard';

const A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function plan(
  roles: FusionPlanItem['roles'],
  orientation: FusionPlanItem['orientation'] = 'style',
): FusionPlanItem {
  return {
    ordinal: 1,
    orientation,
    name: '方案一',
    oneLiner: '一句话',
    roles,
    keep: [],
    avoid: [],
    transplant: { genre: null, worldRules: [], characterFunctions: [] },
    readerPromise: '',
    differentiators: [],
    recommendedStrength: 'medium',
    riskNotes: [],
  };
}

function input(overrides: Partial<StyleDashboardInput> = {}): StyleDashboardInput {
  return {
    imitationStrength: 'medium',
    stylePresetId: null,
    pipeline: null,
    adopted: null,
    participatingRefIds: [A, B],
    ...overrides,
  };
}

describe('四套旋钮的默认态', () => {
  it('无风格卡 / 无方案 → 默认链路、无冲突、无方案、检索规划回落 auto', () => {
    const view = buildStyleDashboard(input());
    expect(view.stylePreset).toBeNull();
    expect(view.imitationStrength).toBe('medium');
    expect(view.referencePlanning).toBe('auto');
    expect(view.fusionPlan).toBeNull();
    expect(view.styleConflicts).toEqual([]);
  });

  it('pipeline 非法值不抛错，检索规划仍回落 auto', () => {
    expect(buildStyleDashboard(input({ pipeline: { referencePlanning: 'nonsense' } })).referencePlanning).toBe('auto');
  });

  it('pipeline 显式 off / always 透出', () => {
    expect(buildStyleDashboard(input({ pipeline: { referencePlanning: 'off' } })).referencePlanning).toBe('off');
    expect(buildStyleDashboard(input({ pipeline: { referencePlanning: 'always' } })).referencePlanning).toBe('always');
  });

  it('风格卡单独存在 → 展示接管维度，但不产生冲突', () => {
    const view = buildStyleDashboard(input({ stylePresetId: 'fanqie' }));
    expect(view.stylePreset?.id).toBe('fanqie');
    expect(view.stylePreset?.overriddenSlots).toContain('sentence');
    expect(view.styleConflicts).toEqual([]);
  });
});

describe('P0-1 风格卡 ↔ 融合方案冲突', () => {
  const stylePlan = {
    plans: [
      plan([
        { refId: A, refTitle: '甲书', role: 'style', weight: 90 },
        { refId: B, refTitle: '乙书', role: 'structure', weight: 60 },
      ]),
    ],
    selectedOrdinal: 1,
  } as const;

  it('风格卡 + 含 style 角色方案 → 报冲突，且点名重叠维度', () => {
    const view = buildStyleDashboard(input({ stylePresetId: 'fanqie', adopted: stylePlan }));
    expect(view.styleConflicts).toHaveLength(1);
    expect(view.styleConflicts[0]?.presetId).toBe('fanqie');
    expect(view.styleConflicts[0]?.dimensions).toEqual(['sentence', 'dialogue', 'figures']);
    expect(view.styleConflicts[0]?.message).toContain('句长分布、对话占比、比喻密度');
    expect(view.fusionPlan?.hasStyleRole).toBe(true);
    expect(view.fusionPlan?.styleAnchorTitle).toBe('甲书');
  });

  it('只启用方案（无风格卡）→ 无冲突，但仍展示文风锚', () => {
    const view = buildStyleDashboard(input({ adopted: stylePlan }));
    expect(view.styleConflicts).toEqual([]);
    expect(view.fusionPlan?.styleAnchorTitle).toBe('甲书');
  });

  it('方案无 style 角色（结构/设定取向）→ 即使有风格卡也不冲突，锚为 null', () => {
    const structurePlan = {
      plans: [
        plan(
          [
            { refId: A, refTitle: '甲书', role: 'structure', weight: 90 },
            { refId: B, refTitle: '乙书', role: 'world', weight: 60 },
          ],
          'structure',
        ),
      ],
      selectedOrdinal: 1,
    } as const;
    const view = buildStyleDashboard(input({ stylePresetId: 'fanqie', adopted: structurePlan }));
    expect(view.styleConflicts).toEqual([]);
    expect(view.fusionPlan?.hasStyleRole).toBe(false);
    expect(view.fusionPlan?.styleAnchorTitle).toBeNull();
  });

  it('方案写了但那本书已不在参与集合 → 锚为 null，不扩大检索集合', () => {
    const view = buildStyleDashboard(input({ adopted: stylePlan, participatingRefIds: [] }));
    expect(view.fusionPlan?.hasStyleRole).toBe(true);
    expect(view.fusionPlan?.styleAnchorTitle).toBeNull();
  });
});

describe('P1-5 avoid 全 avoid 不再静默', () => {
  it('全部参与书被标 avoid → avoidCollapsed=true 且点名退出书名', () => {
    const allAvoid = {
      plans: [
        plan([
          { refId: A, refTitle: '甲书', role: 'avoid', weight: 10 },
          { refId: B, refTitle: '乙书', role: 'avoid', weight: 10 },
        ]),
      ],
      selectedOrdinal: 1,
    } as const;
    const view = buildStyleDashboard(input({ adopted: allAvoid }));
    expect(view.fusionPlan?.avoidCollapsed).toBe(true);
    expect(view.fusionPlan?.avoidedRefTitles).toEqual(['甲书', '乙书']);
  });

  it('只有部分 avoid → avoidCollapsed=false', () => {
    const partial = {
      plans: [
        plan([
          { refId: A, refTitle: '甲书', role: 'style', weight: 90 },
          { refId: B, refTitle: '乙书', role: 'avoid', weight: 20 },
        ]),
      ],
      selectedOrdinal: 1,
    } as const;
    const view = buildStyleDashboard(input({ adopted: partial }));
    expect(view.fusionPlan?.avoidCollapsed).toBe(false);
    expect(view.fusionPlan?.avoidedRefTitles).toEqual(['乙书']);
  });

  it('未采用方案 → 没有 avoid 告警', () => {
    expect(buildStyleDashboard(input()).fusionPlan).toBeNull();
  });
});
