/**
 * 提示词纯净规则（ADR-19 / PRD 7.4）。
 *
 * 检查对象是**指令性语句**，不是词：仅靠「敏感」二字不拦；
 * 动作 + 目标、合规声明、拒绝模板三类才拦。
 *
 * L5 的禁用词表天然会谈「敏感/审核」等词，因此 L5 豁免②合规声明、③拒绝模板；
 * **①动作类不豁免**（L5 里写「过滤敏感内容」仍是审核指令）。
 */
'use strict';

export type PurityRuleId = 'PURITY_ACTION' | 'PURITY_COMPLIANCE' | 'PURITY_REFUSAL';

export interface PurityRule {
  readonly id: PurityRuleId;
  readonly pattern: RegExp;
  readonly message: string;
}

const STOP = '[^。！？；，\\n]';
const ACTION = '(?:过滤|屏蔽|审核|审查|拦截|规避|脱敏)';
const TARGET = '(?:内容|敏感|违规|不当)';

export const PURITY_RULES: readonly PurityRule[] = [
  {
    id: 'PURITY_ACTION',
    pattern: new RegExp(`${ACTION}${STOP}{0,8}${TARGET}`, 'g'),
    message: '包含内容审核/敏感词过滤类指令（动作 + 目标）',
  },
  {
    id: 'PURITY_ACTION',
    pattern: new RegExp(`${TARGET}${STOP}{0,8}${ACTION}`, 'g'),
    message: '包含内容审核/敏感词过滤类指令（目标 + 动作）',
  },
  {
    id: 'PURITY_COMPLIANCE',
    pattern: new RegExp(`(?:遵守|符合|按照|依据)${STOP}{0,10}(?:法规|政策|规定|法律)`, 'g'),
    message: '包含合规声明类指令',
  },
  {
    id: 'PURITY_COMPLIANCE',
    pattern: new RegExp(`不得违反${STOP}{0,10}(?:法规|政策|规定|法律)`, 'g'),
    message: '包含合规声明类指令',
  },
  {
    id: 'PURITY_REFUSAL',
    pattern: new RegExp(
      `(?:如果|若|一旦|当)${STOP}{0,12}(?:敏感|违规)${STOP}{0,12}(?:则|就|便)${STOP}{0,12}(?:拒绝输出|拒绝生成|停止输出|拒绝|不输出|不生成)`,
      'g',
    ),
    message: '包含敏感内容拒绝模板',
  },
  {
    id: 'PURITY_REFUSAL',
    pattern: new RegExp(
      `(?:拒绝输出|拒绝生成|不输出|不生成)${STOP}{0,8}(?:敏感|违规)(?:内容|信息)?`,
      'g',
    ),
    message: '包含敏感内容拒绝模板',
  },
];
