/**
 * P2-6：UI 侧的「接管摘要」必须与 prompt-kit 的真实 overrides 逐项一致。
 * 手抄一份数据可以接受，抄了不校验就是漂移的开始。
 */
import { describe, expect, it } from 'vitest';
import { STYLE_PRESETS } from './style-presets';
import { STYLE_PRESET_OVERRIDES, stylePresetOverrideHint } from '@novel/shared-types';

describe('风格卡接管摘要一致性', () => {
  it('卡片数量与 id 集合完全一致', () => {
    expect(STYLE_PRESET_OVERRIDES.map((item) => item.id)).toEqual(STYLE_PRESETS.map((item) => item.id));
  });

  it('每张卡的 name / 接管口径 / 压掉条数都与 prompt-kit 相同', () => {
    for (const preset of STYLE_PRESETS) {
      const summary = STYLE_PRESET_OVERRIDES.find((item) => item.id === preset.id);
      expect(summary, preset.id).toBeDefined();
      if (summary === undefined) continue;
      expect(summary.name, preset.id).toBe(preset.name);
      expect([...summary.slots], preset.id).toEqual([...preset.overrides.l2Slots]);
      expect(summary.suppressedRules, preset.id).toBe(preset.overrides.l5RuleIds.length);
    }
  });

  it('提示文案把口径换成中文，空接管不会吹成「已接管」', () => {
    const text = stylePresetOverrideHint('fanqie');
    expect(text).toContain('句长');
    expect(text).toContain('段落节奏');
    expect(text).toContain('压掉 1 条负面清单');
    expect(stylePresetOverrideHint('literary')).toContain('不改负面清单');
    expect(stylePresetOverrideHint('nope')).toBe('');
  });
});
