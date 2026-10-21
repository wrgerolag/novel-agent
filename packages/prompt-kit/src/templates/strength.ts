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

export function selectSamplesByStrength<T>(
  samples: readonly T[],
  strength: ImitationStrength,
): T[] {
  return samples.slice(0, STRENGTH_PROFILES[strength].sampleLimit);
}

/** L4 模板的 `{{structureInstruction}}`。 */
export function structureInstructionFor(strength: ImitationStrength): string {
  return STRENGTH_PROFILES[strength].includeStructure
    ? '先按样本归纳场景推进顺序，再写本章；只借鉴结构，不照搬原句。'
    : '只参考样本的语感与句长，不复制其结构。';
}
