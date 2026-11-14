/**
 * 风格卡「接管了哪些口径」的摘要（P2-6）。
 *
 * 为什么放 shared-types：UI 要显示这行提示，但 UI 不能依赖 `@novel/prompt-kit`
 * （后者引 `node:crypto`，进不了浏览器包）。数据抄一份在浏览器侧，就靠
 * `style-preset-overrides.parity.test.ts` 断言「与 STYLE_PRESETS 完全一致」防漂移——
 * 手抄不是问题，抄了不校验才是问题。
 */
'use strict';

/** L2 里可被风格卡覆盖的口径块（与 `prompt-kit` 的 `L2Slot` 同义）。 */
export type StyleSlot = 'sentence' | 'dialogue' | 'figures' | 'paragraph';

export const STYLE_SLOT_LABELS: Readonly<Record<StyleSlot, string>> = {
  sentence: '句长',
  dialogue: '对话占比',
  figures: '比喻密度',
  paragraph: '段落节奏',
};

export interface StylePresetOverrideSummary {
  readonly id: string;
  readonly name: string;
  /** 该卡接管、因此不再渲染 L2 校准值的口径块。 */
  readonly slots: readonly StyleSlot[];
  /** 该卡压掉的 L5 负面清单条数（0 = 不动负面清单）。 */
  readonly suppressedRules: number;
}

export const STYLE_PRESET_OVERRIDES: readonly StylePresetOverrideSummary[] = [
  { id: 'fanqie', name: '番茄短句流（快节奏网文）', slots: ['sentence', 'dialogue', 'figures', 'paragraph'], suppressedRules: 1 },
  { id: 'literary', name: '传统长句文学腔（严肃文学笔法）', slots: ['sentence', 'dialogue', 'figures', 'paragraph'], suppressedRules: 0 },
  { id: 'suspense', name: '悬疑推理流', slots: ['sentence', 'dialogue', 'figures', 'paragraph'], suppressedRules: 0 },
  { id: 'gufeng', name: '古言/历史雅致流', slots: ['sentence', 'figures'], suppressedRules: 0 },
  { id: 'humor', name: '轻松幽默日常流', slots: ['sentence', 'dialogue', 'figures', 'paragraph'], suppressedRules: 0 },
  { id: 'xuanhuan', name: '玄幻修仙·热血升级流', slots: ['sentence', 'dialogue', 'figures'], suppressedRules: 1 },
  { id: 'urban', name: '都市日常·烟火人间', slots: ['sentence', 'dialogue', 'figures'], suppressedRules: 0 },
  { id: 'sweet', name: '现言甜宠·双向奔赴', slots: ['sentence', 'dialogue', 'figures', 'paragraph'], suppressedRules: 0 },
  { id: 'apocalypse', name: '末世生存·写实流', slots: ['sentence', 'dialogue'], suppressedRules: 0 },
  { id: 'system', name: '系统流爽文·任务驱动', slots: ['sentence', 'dialogue'], suppressedRules: 0 },
  { id: 'wuxia', name: '传统武侠·江湖气', slots: ['sentence', 'dialogue', 'figures'], suppressedRules: 0 },
  { id: 'rulehorror', name: '规则怪谈·认知压迫', slots: ['sentence', 'dialogue', 'paragraph'], suppressedRules: 1 },
];

export function stylePresetOverrideSummary(id: string): StylePresetOverrideSummary | null {
  return STYLE_PRESET_OVERRIDES.find((item) => item.id === id) ?? null;
}

/** 给人看的一行：「已接管 句长 / 对话占比；压掉 1 条负面清单」。 */
export function stylePresetOverrideHint(id: string): string {
  const summary = stylePresetOverrideSummary(id);
  if (summary === null) return '';
  const slots = summary.slots.map((slot) => STYLE_SLOT_LABELS[slot]).join(' / ');
  const suppressed = summary.suppressedRules === 0 ? '不改负面清单' : `压掉 ${String(summary.suppressedRules)} 条负面清单`;
  return `已接管：${slots}；${suppressed}`;
}
