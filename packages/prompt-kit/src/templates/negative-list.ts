/**
 * L5 负面清单（PRD 7.4：10–15 条文学表达层禁用词/句式/结构）。
 *
 * 只收文学表达问题（套话、模板表情、标点滥用、结构雷同），不涉及其它话题。
 */
'use strict';

import { STRENGTH_PROFILES, strengthFromWorkSetting, type ImitationStrength, type NegativeListVariant } from './strength';

export const L5_NEGATIVE_ITEMS: readonly string[] = [
  '避免“命运的齿轮开始转动”这类套话。',
  '避免“眼中闪过一丝复杂的光”这类模板表情。',
  '避免连续三段以同一个主语开头。',
  '避免用总结句收尾。',
  '避免用抽象情绪词代替具体感受。',
  // 「短句为主」曾是 L2 的历史口径（0012 播种），后来只删掉没补正向锚，
  // 于是模型收到的是一串「别写长」的否定，短句偏多反而更稳。这条给的是
  // 「该长则长」的正面落点；放在前 8 条内，轻/中/重三档都能取到。
  '句长随场景走：动作密集处可以短，铺陈、心理与景物处要有承得住气息的长句；别让全章都是十几字的短句。',
  '对话按人物当下的状态写：该说完整就说完整，该断才断，不必每句都切成半截。',
  '避免滥用感叹号，也别用破折号解释情绪。',
  '重要场景先想清楚人物此刻想要什么、怕失去什么，再写他做了什么。',
  '优先写只在这个场景才成立的细节，不用放在任何一章都通用的反应。',
  '相邻事件之间写清因果，不用“就在这时”硬转。',
  '人物的转变要有过程和代价，不在一段里解开全部心结。',
  '避免“空气仿佛凝固”“心中五味杂陈”“这一刻时间仿佛静止”这类现成描写。',
  '比喻从本场景的人物与物件里取，不用“如同一把利刃”这类通用喻体。',
  '避免“不禁”“不由得”叠用与“她知道，一切都回不去了”这类预告式旁白。',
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
