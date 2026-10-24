/**
 * 提示词资产与装配（S1-AI-06；架构 §8.2）。
 *
 * 纯函数包：不 import storage、不读库、不调模型。
 * - 层定义与顺序：L1–L7 + worldview，稳定前缀在前；
 * - PromptAssembler：bundleHash / cachePrefixHash / budgetReport；
 * - PurityGuard：模板保存前的审核指令闸门（ADR-19）；
 * - L1–L5 内置模板、仿写强度映射、模板渲染。
 */
'use strict';

import type { NovelId } from '@novel/shared-types';

export {
  DEFAULT_PROMPT_ORDER,
  DYNAMIC_PROMPT_LAYERS,
  isDynamicSegment,
  isPromptSegmentKey,
  isStableSegment,
  PROMPT_LAYERS,
  STABLE_PROMPT_LAYERS,
} from './layers';
export type { PromptLayer, PromptSegmentKey } from './layers';

export {
  assemblePrompt,
  canonicalJson,
  estimatePromptTokens,
  PromptAssembler,
  PromptAssemblyError,
  PROMPT_TOKEN_RATIO,
  sha256Hex,
} from './assembler/assembler';
export type {
  PromptAssembleInput,
  PromptAssemblyErrorCode,
  PromptBudget,
  PromptBudgetReport,
  PromptBundle,
  PromptLayerInput,
  PromptLayerInputs,
  PromptSegment,
  PromptVar,
  PromptVars,
} from './assembler/assembler';

export {
  assertPromptPure,
  checkPurity,
  PromptPurityError,
} from './purity/guard';
export type { PurityResult, PurityViolation } from './purity/guard';
export { PURITY_RULES } from './purity/rules';
export type { PurityRule, PurityRuleId } from './purity/rules';

export {
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  L1_SYSTEM_TEMPLATE,
  L2_STYLE_TEMPLATE,
  L3_SAMPLE_TEMPLATE,
  L4_CHAPTER_TEMPLATE,
  L4_CONTINUATION_TEMPLATE_V2,
  L4_OUTLINE_TEMPLATE_V2,
  L4_SUGGEST_TEMPLATES,
  L5_NEGATIVE_ITEMS,
  L5_VARIANT_COUNTS,
  negativeListForWorkSetting,
  renderNegativeListByStrength,
  renderNegativeListByWorkSetting,
  strengthFromWorkSetting,
  renderTemplate,
  resolveStrengthProfile,
  selectSamplesByStrength,
  STRENGTH_PROFILES,
  structureInstructionFor,
  TemplateRenderError,
} from './templates';
export type {
  BuiltInTemplate,
  ImitationStrength,
  L4TaskKind,
  L4TaskTemplate,
  SuggestMode,
  NegativeListVariant,
  RenderTemplateOptions,
  StrengthProfile,
  TemplateVars,
} from './templates';

export type { NovelId };
