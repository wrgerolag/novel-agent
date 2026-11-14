/** P2-6：UI 下拉的卡片 id 必须与服务端风格卡一一对应（文案可以短，id 不能差）。 */
import { describe, expect, it } from 'vitest';
import { STYLE_PRESET_OVERRIDES } from '@novel/shared-types';
import { STYLE_PRESET_OPTIONS, stylePresetLabel } from './style-presets';

describe('UI 风格预设表', () => {
  it('除「不使用」外，id 集合与服务端完全一致', () => {
    const uiIds = STYLE_PRESET_OPTIONS.map((item) => item.id).filter((id) => id !== '');
    expect(uiIds).toEqual(STYLE_PRESET_OVERRIDES.map((item) => item.id));
  });

  it('每张卡都有文案；未知 id 原样返回（不显示「undefined」）', () => {
    for (const item of STYLE_PRESET_OPTIONS) {
      if (item.id === '') continue;
      expect(stylePresetLabel(item.id).length).toBeGreaterThan(1);
    }
    expect(stylePresetLabel('unknown-id')).toBe('unknown-id');
  });
});
