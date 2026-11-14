/**
 * 文风仪表盘聚合（P0-1 / P1-4 / P1-5）。
 *
 * 纯函数：只读入「作品设置 / pipeline 原始 JSON / 已采用方案 / 参与集合」，
 * 输出一份可序列化的聚合态。runtime 只负责把库里的东西取齐后调它，
 * 因此组合态与告警可以在不启测试库的情况下穷举验证。
 *
 * 之所以要这一层：仿写演进中长出了四套都在「管文风」的旋钮，此前没有一处
 * 能看到它们当前拧成了什么组合，也没有「风格卡 ↔ 融合方案」的交叉检测。
 * 这里只做观察态聚合，不改变任何生成行为。
 */
'use strict';

import { normalizePipelineConfig } from '@novel/ai-engine';
import { detectStyleConflict, stylePresetById } from '@novel/prompt-kit';
import type { FusionPlanItem } from '@novel/storage';

import { computeFusionEffect } from '../chapter/fusion-effect';

export interface StyleDashboardFusionPlan {
  /** 方案取向（如「文风定向」「结构定向」）。 */
  readonly orientation: string;
  /** 方案是否含 `style` 角色（决定融合 L4 是否发「文风向参考书靠拢」）。 */
  readonly hasStyleRole: boolean;
  /** 文风锚那本书的标题（无 style 角色时为 null）。 */
  readonly styleAnchorTitle: string | null;
  /** 全部参与书都被标成 avoid，方案实际未生效（P1-5）。 */
  readonly avoidCollapsed: boolean;
  /** 因 avoid 退出检索集合的书名（界面要说清，不能静默少一本）。 */
  readonly avoidedRefTitles: readonly string[];
}

export interface StyleDashboardConflict {
  readonly presetId: string;
  readonly presetName: string;
  /** 两套机制都约束的维度（L2 槽名 sentence/dialogue/figures）。 */
  readonly dimensions: readonly string[];
  readonly message: string;
}

export interface StyleDashboard {
  /** 当前风格卡（null = 默认链路，未选平台风格）。 */
  readonly stylePreset: { readonly id: string; readonly name: string; readonly overriddenSlots: readonly string[] } | null;
  /** 仿写强度（作品设置口径 light/medium/heavy）。 */
  readonly imitationStrength: 'light' | 'medium' | 'heavy';
  /** 检索规划 off/auto/always。 */
  readonly referencePlanning: 'off' | 'auto' | 'always';
  /** 采用中的融合方案（null = 未启用）。 */
  readonly fusionPlan: StyleDashboardFusionPlan | null;
  /** 风格卡 ↔ 融合方案 冲突告警（观察态，不阻断）。 */
  readonly styleConflicts: readonly StyleDashboardConflict[];
}

export interface StyleDashboardInput {
  /** 作品设置的仿写强度；runtime 已按缺省 'medium' 兜底。 */
  readonly imitationStrength: 'light' | 'medium' | 'heavy';
  /** 作品设置里的风格卡 id，null = 默认链路。 */
  readonly stylePresetId: string | null;
  /** `getPipeline` 返回的原始 JSON（可为 null/非法值，normalize 会兜底）。 */
  readonly pipeline: unknown;
  /** 已采用的融合方案批次；null = 未启用。 */
  readonly adopted: {
    readonly plans: readonly FusionPlanItem[];
    readonly selectedOrdinal: number | null;
  } | null;
  /** 参与融合的书（勾选 ∩ 已解析 ∩ ref_count 截断后的唯一口径）。 */
  readonly participatingRefIds: readonly string[];
}

/**
 * 把四套旋钮聚合成一份可读态。
 *
 * 方案「怎么生效」复用正文期的 `computeFusionEffect`（同一纯函数、同一口径），
 * 不另立一套算法——否则仪表盘显示的锚点/兜底可能与实际生成不一致。
 */
export function buildStyleDashboard(input: StyleDashboardInput): StyleDashboard {
  const stylePreset = input.stylePresetId !== null ? stylePresetById(input.stylePresetId) : null;
  const referencePlanning = normalizePipelineConfig(input.pipeline).referencePlanning;
  const fusion = computeFusionEffect(input.adopted, input.participatingRefIds);
  const planHasStyleRole = fusion.plan?.roles.some((role) => role.role === 'style') ?? false;
  const conflicts = detectStyleConflict(stylePreset, planHasStyleRole);
  const planRoles = input.adopted?.plans.flatMap((plan) => plan.roles) ?? [];
  const refTitleOf = (refId: string): string =>
    planRoles.find((role) => role.refId === refId)?.refTitle || refId;
  return {
    stylePreset:
      stylePreset === null
        ? null
        : {
            id: stylePreset.id,
            name: stylePreset.name,
            overriddenSlots: [...stylePreset.overrides.l2Slots],
          },
    imitationStrength: input.imitationStrength,
    referencePlanning,
    fusionPlan:
      fusion.plan === null
        ? null
        : {
            orientation: fusion.orientation,
            hasStyleRole: planHasStyleRole,
            styleAnchorTitle: fusion.styleAnchorRefId === null ? null : refTitleOf(fusion.styleAnchorRefId),
            avoidCollapsed: fusion.avoidCollapsed,
            avoidedRefTitles: fusion.avoidedRefIds.map(refTitleOf),
          },
    styleConflicts: conflicts.map((conflict) => ({
      presetId: conflict.presetId,
      presetName: conflict.presetName,
      dimensions: [...conflict.dimensions],
      message: conflict.message,
    })),
  };
}
