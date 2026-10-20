import type { NovelId } from '@novel/shared-types';

/**
 * L1–L7 提示词模板资产（架构 §3.2；保持纯粹，模板内容由 server 传入，
 * 不得 import storage）。
 *
 * 骨架期占位：layers.ts / assembler.ts / purity/* / templates/* / calibration.ts
 * 在提示词体系相关任务展开。
 */

/** 提示词层编号（L1 系统层 … L7 评测层）。 */
export type PromptLayer = 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7';

/** 层顺序常量（装配顺序自上而下）。 */
export const PROMPT_LAYERS: readonly PromptLayer[] = [
  'L1',
  'L2',
  'L3',
  'L4',
  'L5',
  'L6',
  'L7',
];

export type { NovelId };
