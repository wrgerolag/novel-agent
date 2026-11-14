/**
 * L5 负面清单 + 正向配额（PRD 7.4；2026-11-08 反AI味扩充）。
 *
 * 只收文学表达问题（套话、模板表情、标点滥用、结构雷同），不涉及其它话题。
 *
 * 2026-11-08 起本文件是「分级词表」的唯一事实源，同时服务两处：
 * 1. `renderNegativeListByStrength` —— 生成期 system prompt（L5 层）；
 * 2. `styleGuardForWorkSetting` —— 生成后的确定性检测（ai-engine/style/metrics），
 *    不再从提示词文本反抽短语（旧引号正则只对自定义模板兜底）。
 *
 * 分级（tier）：
 * - zero：零容忍套话短语，命中即违规（检测侧计 negativeHits）；
 * - density：密度级顺手词，按「每千 CJK 字」给上限（检测侧计 densityHits）；
 * - structure：结构/句式禁令，进提示词约束，不逐条正则检测；
 * - seed：正向配额（感官锚点、闲笔、潜台词……），只进提示词。
 *
 * 兼容性：旧 15 条的相对顺序保持不变（basic=前8、standard=旧全量15），
 * 新条目只追加在尾部；渲染新增「本章配额（正向）」小节。
 */
'use strict';

import { STRENGTH_PROFILES, strengthFromWorkSetting, type ImitationStrength, type NegativeListVariant } from './strength';

export type L5Tier = 'zero' | 'density' | 'structure' | 'seed';

export interface L5Rule {
  readonly id: string;
  readonly tier: L5Tier;
  readonly text: string;
  /** zero/density：检测短语（子串匹配，由 ai-engine 消费）。 */
  readonly phrases?: readonly string[];
  /** density：每千 CJK 字允许出现次数上限。 */
  readonly perKiloCap?: number;
}

/** 负面清单（旧 15 条在前，顺序不变；新条目只追加）。 */
export const L5_RULES: readonly L5Rule[] = [
  // ── 旧 15 条（2026-06 起，顺序不动） ──
  {
    id: 'cliche_fate',
    tier: 'zero',
    text: '避免“命运的齿轮开始转动”这类套话。',
    phrases: ['命运的齿轮'],
  },
  {
    id: 'cliche_face',
    tier: 'zero',
    text: '避免“眼中闪过一丝复杂的光”这类模板表情。',
    phrases: ['眼中闪过一丝', '眸中闪过', '眼底闪过', '眼底掠过'],
  },
  { id: 'struct_same_subject', tier: 'structure', text: '避免连续三段以同一个主语开头。' },
  { id: 'struct_summary_end', tier: 'structure', text: '避免用总结句收尾。' },
  { id: 'struct_abstract_emotion', tier: 'structure', text: '避免用抽象情绪词代替具体感受。' },
  // 「短句为主」曾是 L2 的历史口径（0012 播种），后来只删掉没补正向锚，
  // 于是模型收到的是一串「别写长」的否定，短句偏多反而更稳。这条给的是
  // 「该长则长」的正面落点；放在前 8 条内，轻/中/重三档都能取到。
  {
    id: 'struct_sentence_rhythm',
    tier: 'structure',
    text: '句长随场景走：动作密集处可以短，铺陈、心理与景物处要有承得住气息的长句；别让全章都是十几字的短句。',
  },
  {
    id: 'struct_dialogue_state',
    tier: 'structure',
    text: '对话按人物当下的状态写：该说完整就说完整，该断才断，不必每句都切成半截。',
  },
  { id: 'struct_punct', tier: 'structure', text: '避免滥用感叹号，也别用破折号解释情绪。' },
  {
    id: 'struct_intent_first',
    tier: 'structure',
    text: '重要场景先想清楚人物此刻想要什么、怕失去什么，再写他做了什么。',
  },
  {
    id: 'struct_scene_unique',
    tier: 'structure',
    text: '优先写只在这个场景才成立的细节，不用放在任何一章都通用的反应。',
  },
  {
    id: 'cliche_transition',
    tier: 'zero',
    text: '相邻事件之间写清因果，不用“就在这时”硬转。',
    phrases: ['就在这时'],
  },
  {
    id: 'struct_change_cost',
    tier: 'structure',
    text: '人物的转变要有过程和代价，不在一段里解开全部心结。',
  },
  {
    id: 'cliche_frozen_air',
    tier: 'zero',
    text: '避免“空气仿佛凝固”“心中五味杂陈”“这一刻时间仿佛静止”这类现成描写。',
    phrases: ['空气仿佛凝固', '空气瞬间安静', '心中五味杂陈', '时间仿佛静止', '这一刻，时间'],
  },
  {
    id: 'struct_local_metaphor',
    tier: 'structure',
    text: '比喻从本场景的人物与物件里取，不用“如同一把利刃”这类通用喻体。',
  },
  {
    id: 'cliche_foretell',
    tier: 'zero',
    text: '避免“她知道，一切都回不去了”这类预告式旁白，也不用作者跳出来替人物剧透。',
    phrases: ['她知道，一切都回不去了', '他不知道的是', '她不知道的是', '这一切才刚刚开始', '命运的伏笔'],
  },
  // ── 2026-11-08 追加（来源：Lorn《去AI味重写》、duoyang666/ai_novel 实战词库） ──
  {
    id: 'cliche_dialogue_modifier',
    tier: 'zero',
    text: '对话不带万能修饰——“他坚定的眼神”“缓缓地说”“深吸一口气”“倒吸一口凉气”这类修饰能删就删，让台词自己站住。',
    phrases: [
      '缓缓地说',
      '深吸一口气',
      '倒吸一口凉气',
      '目光如炬',
      '眼神一凛',
      '瞳孔骤缩',
      '指节泛白',
      '心中一凛',
      '心中一震',
      '心头一震',
      '面色一变',
      '脸色一变',
      '神色复杂',
      '嘴角勾起一抹',
      '嘴角扬起一抹',
      '嘴角扯出一抹',
      '喉间溢出',
    ],
  },
  {
    id: 'struct_not_but',
    tier: 'structure',
    text: '要说的就是那件事时直接写它，不用“不是A，而是B”的否定铺垫，也不用“与其说是…不如说是…”。',
  },
  {
    id: 'struct_tricolon',
    tier: 'structure',
    text: '不用三项并列凑气势，也不用排比句撑场面；两点够就写两点。',
  },
  {
    id: 'struct_reference_swap',
    tier: 'structure',
    text: '同一段里指同一个人只用一种叫法，不换名字、不换代词花样。',
  },
  {
    id: 'cliche_abstract_subject',
    tier: 'zero',
    text: '感受由人来承担：写“她胸前一冷”，不写“寒意刺进她的胸膛”；抽象名词（寒意、悲伤、绝望）不做动作的主语。',
    phrases: ['寒意刺进', '悲伤淹没', '绝望吞噬', '恐惧攫住', '寒意爬上'],
  },
  {
    id: 'density_quantifier',
    tier: 'density',
    text: '“一丝”“一抹”“几分”“一股”“些许”这类万能量词尽量不用；要用就落在真有分量的地方。',
    phrases: ['一丝', '一抹', '几分', '一股', '些许', '隐约'],
    perKiloCap: 2,
  },
  {
    id: 'density_simile',
    tier: 'density',
    text: '“仿佛”“宛如”“犹如”一章至多一两次；更多时候直接写那个画面本身。',
    phrases: ['仿佛', '宛如', '宛若', '犹如', '如同'],
    perKiloCap: 2,
  },
  {
    id: 'density_soft_adverb',
    tier: 'density',
    text: '“缓缓”“轻轻”“微微”“淡淡”这类软副词每章最多两三次，动作直接写。',
    phrases: ['缓缓', '轻轻', '微微', '淡淡', '悄悄'],
    perKiloCap: 2,
  },
  {
    id: 'density_involuntary',
    tier: 'density',
    text: '“不禁”“不由得”“下意识地”“忍不住”一章至多一处；情绪直接从动作里露出来。',
    phrases: ['不禁', '不由得', '不由自主', '下意识地', '忍不住'],
    perKiloCap: 1,
  },
  {
    id: 'density_sudden',
    tier: 'density',
    text: '“突然”“忽然”“猛地”每章最多两三次，转折靠事件本身，不靠副词报幕。',
    phrases: ['突然', '忽然', '猛地'],
    perKiloCap: 2,
  },
];

/**
 * 正向配额（本章"必须做"的种子；全部档位都渲染）。
 *
 * P1-2：条数从「写死的 3 处 / 2 处 / 每五百字」改为按本章目标字数折算——
 * 4000 字的章和 1200 字的续写片段，用同一句「至少三处感官细节」显然不是一回事。
 * 这里保留 4000 字基准的那一份，既有的引用（测试、UI 计数）不变。
 */
export const L5_SEED_ITEMS: readonly string[] = seedItemsFor(4000);

/** 配额折算：基准 4000 字 → 感官 3 处、闲笔 2 处、每 500 字一处新鲜表达。 */
export interface SeedQuota {
  readonly sense: number;
  readonly aside: number;
  readonly freshEvery: number;
}

export function seedQuotaFor(wordTarget: number): SeedQuota {
  const target = Number.isFinite(wordTarget) && wordTarget > 0 ? Math.min(wordTarget, 20000) : 4000;
  return {
    sense: Math.min(6, Math.max(3, Math.round(target / 1300))),
    aside: Math.min(4, Math.max(2, Math.round(target / 2000))),
    freshEvery: 500,
  };
}

function seedItemsFor(wordTarget: number): readonly string[] {
  const quota = seedQuotaFor(wordTarget);
  const freshCount = Math.max(1, Math.round(wordTarget / quota.freshEvery));
  return [
    `本章至少 ${String(quota.sense)} 处落在身体上的感官细节（温度、疼痛、气味、声音、触感按场景取用），不能只有看见。`,
    `留 ${String(quota.aside)} 处与主线无关的小闲笔（一个小动作、一件不顺手的物件），别让每个细节都为剧情服务。`,
    `全章放 ${String(freshCount)} 处不那么常见的表达，或具体数字、名目，替代顺手可得的套话（约每 ${String(quota.freshEvery)} 字一处）。`,
    '至少一处潜台词对话：人物说的和想的不一样。',
    '允许一点结构上的不完美：一次跳时间、一次少交代的过渡，不必每段都严丝合缝。',
  ];
}

/**
 * P1-2：正例锚——每条禁令配一组「改前 / 改后」。
 *
 * 只有禁令时，模型知道要避开什么，却不知道替代品长什么样；对照句给的是
 * 「同一个意思还能怎么写」的可执行落点。只放在 L5 一处（不进 L1/L2），
 * 并且**明令不许照抄**——这几句是写法样本，不是可用素材。
 * 每条 ≤80 字，避免示例本身变成新的模板腔。
 */
export const L5_ANCHOR_PAIRS: readonly { readonly before: string; readonly after: string }[] = [
  {
    before: '他眼中闪过一丝复杂的光，缓缓说道：“你来了。”',
    after: '他的手在门框上停了半秒。“你来了。”',
  },
  {
    before: '一股寒意刺进她的胸膛，绝望瞬间淹没了她。',
    after: '她摸到自己的手在抖，指尖凉得像刚从水里捞出来。',
  },
  {
    before: '她知道，一切都回不去了。',
    after: '她把那张纸折好，塞进最底下那本书里，再把书架推回原位。',
  },
  {
    before: '就在这时，门开了。',
    after: '钥匙在锁孔里转了两圈，卡住，又退出来。',
  },
];

function renderAnchorBlock(): string[] {
  return [
    '对照写法（只学怎么落笔，一字不许照抄这些句子）：',
    ...L5_ANCHOR_PAIRS.map(
      (pair, index) =>
        `${String(index + 1)}. 改前：${pair.before}\n   改后：${pair.after}`,
    ),
  ];
}

export const L5_VARIANT_COUNTS: Readonly<Record<NegativeListVariant, number>> = {
  basic: 8,
  standard: 15,
  strong: 25,
};

/** 兼容导出：设置页计数等旧调用方仍按「条目文本数组」消费。 */
export const L5_NEGATIVE_ITEMS: readonly string[] = L5_RULES.map((rule) => rule.text);

/** 规则 id 清单（风格卡 overrides / 测试引用，避免手抄字符串失配）。 */
export const L5_RULE_IDS: readonly string[] = L5_RULES.map((rule) => rule.id);

function rulesForVariant(
  variant: NegativeListVariant,
  excludeRuleIds?: readonly string[],
): readonly L5Rule[] {
  const rules = L5_RULES.slice(0, L5_VARIANT_COUNTS[variant]);
  if (excludeRuleIds === undefined || excludeRuleIds.length === 0) return rules;
  const excluded = new Set(excludeRuleIds);
  return rules.filter((rule) => !excluded.has(rule.id));
}

export interface NegativeListRenderOptions {
  /** 风格卡接管的条目（P1-1）：不渲染，也不检测。 */
  readonly excludeRuleIds?: readonly string[];
  /** 本章目标字数（P1-2）：正向配额按它折算，缺省按 4000 字。 */
  readonly wordTarget?: number;
  /** 是否附「改前/改后」对照（默认附；预览与旁路可关）。 */
  readonly includeAnchors?: boolean;
}

export function renderNegativeListByStrength(
  strength: ImitationStrength,
  options: NegativeListRenderOptions = {},
): string {
  const variant = STRENGTH_PROFILES[strength].negativeListVariant;
  const items = rulesForVariant(variant, options.excludeRuleIds);
  const lines = [
    '负面清单（只约束文学表达层）：',
    ...items.map((item, index) => `${String(index + 1)}. ${item.text}`),
    '本章配额（正向）：',
    ...seedItemsFor(options.wordTarget ?? 4000).map((item) => `- ${item}`),
  ];
  if (options.includeAnchors !== false) lines.push(...renderAnchorBlock());
  return lines.join('\n');
}

/** 作品设置（light/medium/heavy）→ 该强度实际生效的 L5 清单版本与条数（不含正向配额）。 */
export function negativeListForWorkSetting(
  raw: string,
  excludeRuleIds?: readonly string[],
): {
  readonly variant: NegativeListVariant;
  readonly itemCount: number;
} {
  const variant = STRENGTH_PROFILES[strengthFromWorkSetting(raw)].negativeListVariant;
  return { variant, itemCount: rulesForVariant(variant, excludeRuleIds).length };
}

/** 按作品设置的仿写强度渲染 L5（生成链路用这一条，别让强度停在设置页）。 */
export function renderNegativeListByWorkSetting(
  raw: string,
  options: NegativeListRenderOptions = {},
): string {
  return renderNegativeListByStrength(strengthFromWorkSetting(raw), options);
}

export interface DensityPhrase {
  readonly phrase: string;
  readonly perKiloCap: number;
}

/** 检测侧词表（zero 命中即计，density 按每千字上限）。 */
export interface StyleGuard {
  readonly zero: readonly string[];
  readonly density: readonly DensityPhrase[];
  /** P0-5：本档位标识与可见规则数，供告警标注「哪档、第几条」。 */
  readonly variant: NegativeListVariant;
  readonly ruleCount: number;
  /** 短语 → 规则编号（1 起），让告警能指出命中了被明确告知的那一条。 */
  readonly phraseRuleNos: Readonly<Record<string, number>>;
}

/**
 * 确定性检测词表（zero 命中即计，density 按每千字上限）。
 *
 * P0-5：与渲染档位**同源**。此前恒用全量 25 条，light 档只被告知 8 条规则，
 * 却会因为第 9–25 条的词被判「命中」——作者看到的是从没被告知的规则告警。
 * 现在按 `L5_VARIANT_COUNTS` 截断同一份 `L5_RULES`，并回传档位与规则编号。
 */
export function styleGuardForWorkSetting(
  raw: string,
  excludeRuleIds?: readonly string[],
): StyleGuard {
  const strength = strengthFromWorkSetting(raw);
  const variant = STRENGTH_PROFILES[strength].negativeListVariant;
  const rules = rulesForVariant(variant, excludeRuleIds);
  const zero = new Set<string>();
  const density: DensityPhrase[] = [];
  const densitySeen = new Set<string>();
  const phraseRuleNos: Record<string, number> = {};
  for (const [index, rule] of rules.entries()) {
    if (rule.phrases === undefined) continue;
    for (const phrase of rule.phrases) {
      if (phraseRuleNos[phrase] === undefined) phraseRuleNos[phrase] = index + 1;
    }
    if (rule.tier === 'zero') {
      for (const phrase of rule.phrases) zero.add(phrase);
    }
    if (rule.tier === 'density' && rule.perKiloCap !== undefined) {
      for (const phrase of rule.phrases) {
        if (!densitySeen.has(phrase)) {
          densitySeen.add(phrase);
          density.push({ phrase, perKiloCap: rule.perKiloCap });
        }
      }
    }
  }
  return { zero: [...zero], density, variant, ruleCount: rules.length, phraseRuleNos };
}

/** 旁路提示词（局部建议/续写）用的精简版文风底线：不带正文任务，只防顺手套话。 */
export function compactStyleGuard(): string {
  return [
    '文风底线（只约束表达，不改动内容）：',
    '- 不用“眼中闪过一丝”“嘴角勾起一抹”“空气仿佛凝固”这类模板表达，不写总结句与预告式旁白；',
    '- 少用“仿佛”“一丝”“一抹”“缓缓”“淡淡”“不由得”这类顺手词，动作与画面优先；',
    '- 不直述情绪：不写“他很紧张”，写手上的动作、呼吸和声音；',
    '- 句子长短随场景交替，连续五句以上长短相近就是失败；',
    '- 保持任务要求的输出格式，不追加解释。',
  ].join('\n');
}

export type { ImitationStrength, NegativeListVariant };
