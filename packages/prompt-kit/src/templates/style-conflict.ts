/**
 * 风格卡 ↔ 融合方案 冲突检测（P0-1）。
 *
 * 两套机制都在「管文风」，且会落到同一批维度上：
 * - 风格卡把硬数值（句长/对话/比喻……）直接注入 L2（`applyPresetOverridesToL2` 摘除被接管段）；
 * - 融合方案的 `style` 角色在 L4 追加「文风向《X》靠拢（句长分布、对话占比、比喻密度、叙述人称）」。
 *
 * 两者不同层但同维度，模型被两向拉扯，结果可能既不像卡也不像参考书。
 * 这里只做**观察态**的冲突声明，不改动任何生成行为——作者看到提示后自己决定保留哪个。
 *
 * 判定口径：风格卡里写死数值/区间的 L2 槽（`overrides.l2Slots`）才是「接管」，
 * 与融合 L4 真正覆盖的维度（句长= sentence / 对话= dialogue / 比喻= figures）求交集。
 * 「人称」在融合 L4 里出现但不在 L2 槽体系内，不计入重叠（它不与风格卡直接打架）。
 */
'use strict';

import { type L2Slot, L2_SLOT_MARKERS, type StylePreset } from './style-presets';

export interface StyleConflict {
  /** 触发冲突的风格卡 id。 */
  readonly presetId: string;
  /** 触发冲突的风格卡名（给人看）。 */
  readonly presetName: string;
  /** 两套机制都约束的维度（L2 槽）。 */
  readonly dimensions: readonly L2Slot[];
  /** 给作者看的一行说明。 */
  readonly message: string;
}

/** 融合 L4「文风向参考书靠拢」真正覆盖的 L2 维度（句长/对话/比喻；叙述人称不在 L2 槽体系）。 */
const FUSION_L4_SLOTS: readonly L2Slot[] = ['sentence', 'dialogue', 'figures'];

/**
 * 当风格卡已设、且采用方案含 `style` 角色时，返回重叠维度上的冲突提示；
 * 任一条件不满足都返回空数组（无冲突）。
 */
export function detectStyleConflict(
  preset: StylePreset | null,
  planHasStyleRole: boolean,
): readonly StyleConflict[] {
  if (preset === null || !planHasStyleRole) return [];
  const overlapped = preset.overrides.l2Slots.filter((slot) => FUSION_L4_SLOTS.includes(slot));
  if (overlapped.length === 0) return [];
  const dimLabels = overlapped.map((slot) => L2_SLOT_MARKERS[slot]).join('、');
  return [
    {
      presetId: preset.id,
      presetName: preset.name,
      dimensions: overlapped,
      message: `风格卡《${preset.name}》已接管「${dimLabels}」，与融合方案「文风向参考书靠拢（句长分布、对话占比、比喻密度、叙述人称）」双重约束这些维度——模型会被两套口径同时拉扯，可能既不像卡也不像参考书。建议只保留其一。`,
    },
  ];
}
