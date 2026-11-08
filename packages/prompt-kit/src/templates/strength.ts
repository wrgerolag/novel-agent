/**
 * 仿写强度映射（PRD 7.4）。
 *
 * 轻=仅 L2 文风项 + 1–2 段样本 + 基础清单；
 * 中=文风+结构 + 2–3 段 + 标准清单；
 * 重=全量 + 3–5 段 + 强化清单。
 *
 * 映射是纯函数；L4 模板通过 `vars.strengthProfile` 消费 sampleLimit/structureInstruction。
 */
'use strict';

export type ImitationStrength = 'light' | 'mid' | 'heavy';
export type NegativeListVariant = 'basic' | 'standard' | 'strong';

export interface StrengthProfile {
  readonly strength: ImitationStrength;
  readonly sampleLimit: number;
  readonly includeStructure: boolean;
  readonly negativeListVariant: NegativeListVariant;
}

export const STRENGTH_PROFILES: Readonly<Record<ImitationStrength, StrengthProfile>> = {
  light: {
    strength: 'light',
    sampleLimit: 2,
    includeStructure: false,
    negativeListVariant: 'basic',
  },
  mid: {
    strength: 'mid',
    sampleLimit: 3,
    includeStructure: true,
    negativeListVariant: 'standard',
  },
  heavy: {
    strength: 'heavy',
    sampleLimit: 5,
    includeStructure: true,
    negativeListVariant: 'strong',
  },
};

export function resolveStrengthProfile(strength: string): StrengthProfile {
  if (strength === 'light' || strength === 'mid' || strength === 'heavy') {
    return STRENGTH_PROFILES[strength];
  }
  throw new Error(`未知仿写强度：${strength}（允许 light/mid/heavy）`);
}

/**
 * 作品设置里的仿写强度用 `light|medium|heavy`（storage/server/UI 三处已定名），
 * 本包的历史档位名用 `mid`。这一层是唯一允许的翻译点，禁止在各调用处各写一份三元判断。
 */
export function strengthFromWorkSetting(raw: string): ImitationStrength {
  if (raw === 'light' || raw === 'heavy') return raw;
  if (raw === 'medium' || raw === 'mid') return 'mid';
  throw new Error(`未知仿写强度：${raw}（作品设置允许 light/medium/heavy）`);
}

export function selectSamplesByStrength<T>(
  samples: readonly T[],
  strength: ImitationStrength,
): T[] {
  return samples.slice(0, STRENGTH_PROFILES[strength].sampleLimit);
}

/** L4 模板的 `{{structureInstruction}}`。 */
export function structureInstructionFor(strength: ImitationStrength): string {
  return STRENGTH_PROFILES[strength].includeStructure
    ? '可参考样本的叙事节奏与场景转换的手感，但本章的结构由本章的事件与人物决定，不照搬原句。'
    : '只参考样本的语感与句长，不复制其结构。';
}
