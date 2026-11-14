/**
 * 风格卡 ↔ 融合方案 冲突检测（P0-1）。
 *
 * 只做观察态声明：风格卡接管了「句长/对话/比喻」这类 L2 维度，而融合 L4 的
 * 「文风向参考书靠拢」也覆盖这些维度时，给作者一行提示。不改动任何生成行为。
 */
import { describe, expect, it } from 'vitest';

import { type StylePreset, stylePresetById } from './style-presets';
import { detectStyleConflict } from './style-conflict';

/** 合成一张只接管「段落」的风格卡（段落不在融合 L4 覆盖的维度内，用于测"无重叠"分支）。 */
function paragraphOnlyPreset(): StylePreset {
  return {
    id: 'synthetic-paragraph',
    name: '合成·只管段落',
    verdict: '',
    l2Text: '',
    overrides: { l2Slots: ['paragraph'], l5RuleIds: [], reason: '只接管段落' },
  };
}

describe('detectStyleConflict', () => {
  it('未选风格卡 → 无冲突', () => {
    expect(detectStyleConflict(null, true)).toEqual([]);
  });

  it('方案不含 style 角色 → 无冲突', () => {
    const preset = stylePresetById('fanqie');
    expect(detectStyleConflict(preset, false)).toEqual([]);
  });

  it('风格卡接管 sentence/dialogue/figures 且方案含 style 角色 → 命中冲突（paragraph 不计）', () => {
    const preset = stylePresetById('fanqie'); // overrides: sentence/dialogue/figures/paragraph
    const conflicts = detectStyleConflict(preset, true);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.presetId).toBe('fanqie');
    expect([...(conflicts[0]?.dimensions ?? [])].sort()).toEqual(['dialogue', 'figures', 'sentence']);
  });

  it('风格卡只接管 paragraph（不与融合 L4 重叠）→ 无冲突', () => {
    expect(detectStyleConflict(paragraphOnlyPreset(), true)).toEqual([]);
  });

  it('冲突 message 点名了重叠维度与融合 L4 口径', () => {
    const preset = stylePresetById('fanqie');
    const conflicts = detectStyleConflict(preset, true);
    expect(conflicts[0]?.message).toContain('句长');
    expect(conflicts[0]?.message).toContain('句长分布、对话占比、比喻密度、叙述人称');
  });
});
