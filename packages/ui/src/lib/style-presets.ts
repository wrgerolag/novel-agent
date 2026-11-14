/**
 * 风格预设的 UI 侧唯一文案源：id 与 server 端 `prompt-kit/templates/style-presets.ts`
 * 的 STYLE_PRESETS 一一同源（id 不可改，服务端按 id 校验并注入 L2）。
 * SettingsPage 的下拉/状态行与 LibraryPage 的作品卡徽标共用这份表，改文案只改这里。
 */
export const STYLE_PRESET_OPTIONS: readonly { readonly id: string; readonly name: string }[] = [
  { id: '', name: '不使用（默认）' },
  { id: 'fanqie', name: '番茄短句流（快节奏网文）' },
  { id: 'literary', name: '传统长句文学腔' },
  { id: 'suspense', name: '悬疑推理流' },
  { id: 'gufeng', name: '古言/历史雅致流' },
  { id: 'humor', name: '轻松幽默日常流' },
  { id: 'xuanhuan', name: '玄幻修仙·热血升级流' },
  { id: 'urban', name: '都市日常·烟火人间' },
  { id: 'sweet', name: '现言甜宠·双向奔赴' },
  { id: 'apocalypse', name: '末世生存·写实流' },
  { id: 'system', name: '系统流爽文·任务驱动' },
  { id: 'wuxia', name: '传统武侠·江湖气' },
  { id: 'rulehorror', name: '规则怪谈·认知压迫' },
];

export function stylePresetLabel(id: string): string {
  return STYLE_PRESET_OPTIONS.find((item) => item.id === id)?.name ?? id;
}
