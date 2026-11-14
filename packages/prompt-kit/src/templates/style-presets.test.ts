/** 风格预设单测：数据完整性 + 检测短语并入口径 + P1-1 覆盖关系。 */
import { describe, expect, it } from 'vitest';
import { L2_STYLE_TEMPLATE_V2 } from './l1-l5';
import { L5_RULE_IDS } from './negative-list';
import {
  L2_SLOT_MARKERS,
  STYLE_PRESETS,
  applyPresetOverridesToL2,
  stylePresetById,
  stylePresetNames,
} from './style-presets';

describe('风格预设', () => {
  it('十二张卡齐全，id 唯一，文本非空且不含审核类措辞', () => {
    expect(STYLE_PRESETS).toHaveLength(12);
    const ids = new Set(STYLE_PRESETS.map((preset) => preset.id));
    expect(ids.size).toBe(STYLE_PRESETS.length);
    const BLOCKLIST_WORDS = ['敏感', '审核', '合规', '违禁', '政治', '过滤'];
    for (const preset of STYLE_PRESETS) {
      expect(preset.verdict.length).toBeGreaterThan(6);
      expect(preset.l2Text.length).toBeGreaterThan(100);
      for (const word of BLOCKLIST_WORDS) {
        expect(preset.l2Text, `${preset.id} 不应出现「${word}」`).not.toContain(word);
      }
    }
  });

  it('按 id 取卡；未知 id 返回 null 不抛错', () => {
    expect(stylePresetById('fanqie')?.name).toContain('番茄');
    expect(stylePresetById('nope')).toBeNull();
    expect(stylePresetNames().map((item) => item.id)).toContain('gufeng');
  });
});

describe('P1-1 覆盖关系', () => {
  it('每张卡都声明 overrides，引用的 L5 规则 id 真实存在', () => {
    for (const preset of STYLE_PRESETS) {
      expect(preset.overrides.reason.length, `${preset.id} 要写清为什么覆盖`).toBeGreaterThan(8);
      for (const ruleId of preset.overrides.l5RuleIds) {
        expect(L5_RULE_IDS, `${preset.id} 引用了不存在的 L5 规则 ${ruleId}`).toContain(ruleId);
      }
    }
  });

  it('被接管的 L2 段被摘掉，未接管的一句不动；视角行永不被摘', () => {
    for (const preset of STYLE_PRESETS) {
      const rendered = applyPresetOverridesToL2(L2_STYLE_TEMPLATE_V2, preset);
      for (const slot of preset.overrides.l2Slots) {
        expect(rendered, `${preset.id} 应摘掉 ${slot}`).not.toContain(L2_SLOT_MARKERS[slot]);
      }
      // 视角是视角，不是风格偏好：任何卡都不该把它摘掉。
      expect(rendered).toContain('叙事视角 {{pov}}');
      // 未接管的段仍在（至少不是「全摘」）。
      const keptSlots = (Object.keys(L2_SLOT_MARKERS) as (keyof typeof L2_SLOT_MARKERS)[]).filter(
        (slot) => !preset.overrides.l2Slots.includes(slot),
      );
      for (const slot of keptSlots) {
        expect(rendered, `${preset.id} 不该摘掉 ${slot}`).toContain(L2_SLOT_MARKERS[slot]);
      }
    }
  });

  it('静态冲突：同一口径在最终 L2 文本里最多出现一处', () => {
    const PATTERNS: Readonly<Record<string, RegExp>> = {
      sentence: /平均句长|句长：平均/gu,
      dialogue: /对话占比/gu,
      figures: /比喻密度|比喻\s*[≤<]/gu,
      paragraph: /段落节奏|段落：/gu,
    };
    for (const preset of STYLE_PRESETS) {
      const finalText = `${applyPresetOverridesToL2(L2_STYLE_TEMPLATE_V2, preset)}\n${preset.l2Text}`;
      for (const [slot, pattern] of Object.entries(PATTERNS)) {
        const hits = finalText.match(pattern)?.length ?? 0;
        expect(hits, `${preset.id} 的 ${slot} 口径出现了 ${String(hits)} 处`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('没有选中卡时 L2 原样返回（默认链路零变化）', () => {
    expect(applyPresetOverridesToL2(L2_STYLE_TEMPLATE_V2, null)).toBe(L2_STYLE_TEMPLATE_V2);
  });

  it('作者改过 L2 文案（标记对不上）时保持原样，不整段吞掉', () => {
    const edited = '写作风格：\n- 我的句长习惯：短句为主。\n- 少用感叹号。';
    const rendered = applyPresetOverridesToL2(edited, stylePresetById('fanqie'));
    expect(rendered).toBe(edited);
  });
});
