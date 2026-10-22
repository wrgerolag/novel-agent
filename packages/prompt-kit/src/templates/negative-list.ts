/**
 * L5 负面清单（PRD 7.4：10–15 条文学表达层禁用词/句式/结构）。
 *
 * 只收文学表达问题；不收内容安全/敏感词（纯净原则）。清单中出现「敏感」
 * 是为了约束抽象情绪词，不是审核指令——PurityGuard 的 L5 白名单会放行。
 */
'use strict';

import { STRENGTH_PROFILES, strengthFromWorkSetting, type ImitationStrength, type NegativeListVariant } from './strength';

export const L5_NEGATIVE_ITEMS: readonly string[] = [
  '避免“命运的齿轮开始转动”这类套话。',
  '避免“眼中闪过一丝复杂的光”这类模板表情。',
  '避免连续三段以同一个主语开头。',
  '避免用总结句收尾。',
  '避免滥用感叹号。',
  '避免“不禁”“不由得”叠用。',
  '避免“空气仿佛凝固”。',
  '避免“心中五味杂陈”。',
  '避免“如同一把利刃”这类现成比喻。',
  '避免“这一刻，时间仿佛静止”。',
  '避免“她知道，一切都回不去了”这种预告式旁白。',
  '避免用“敏感”这类抽象词代替具体感受。',
  '避免每段都写天气。',
  '避免人物对话全部用完整句。',
  '避免用破折号解释情绪。',
];

export const L5_VARIANT_COUNTS: Readonly<Record<NegativeListVariant, number>> = {
  basic: 8,
  standard: 12,
  strong: 15,
};

export function renderNegativeListByStrength(strength: ImitationStrength): string {
  const variant = STRENGTH_PROFILES[strength].negativeListVariant;
  const count = L5_VARIANT_COUNTS[variant];
  const items = L5_NEGATIVE_ITEMS.slice(0, count);
  return [
    '负面清单（只约束文学表达层）：',
    ...items.map((item, index) => `${String(index + 1)}. ${item}`),
  ].join('\n');
}

/** 作品设置（light/medium/heavy）→ 该强度实际生效的 L5 清单版本与条数。 */
export function negativeListForWorkSetting(raw: string): {
  readonly variant: NegativeListVariant;
  readonly itemCount: number;
} {
  const variant = STRENGTH_PROFILES[strengthFromWorkSetting(raw)].negativeListVariant;
  return { variant, itemCount: L5_VARIANT_COUNTS[variant] };
}

/** 按作品设置的仿写强度渲染 L5（生成链路用这一条，别让强度停在设置页）。 */
export function renderNegativeListByWorkSetting(raw: string): string {
  return renderNegativeListByStrength(strengthFromWorkSetting(raw));
}

export type { ImitationStrength, NegativeListVariant };
