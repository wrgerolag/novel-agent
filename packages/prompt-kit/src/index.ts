/**
 * 提示词资产与装配（S1-AI-06；架构 §8.2）。
 *
 * 纯函数包：不 import storage、不读库、不调模型。
 * - 层定义与顺序：L1–L7 + worldview，稳定前缀在前；
 * - PromptAssembler：bundleHash / cachePrefixHash / budgetReport；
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
  RETIRED_PROMPT_LAYERS,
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
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  DATA_BLOCK_DECLARATION,
  DATA_BLOCK_END,
  DATA_BLOCK_START,
  DEFAULT_DATA_LABELS,
  renderDataBlock,
  wrapDataVars,
  L1_SYSTEM_TEMPLATE,
  L2_STYLE_TEMPLATE,
  L2_STYLE_TEMPLATE_V2,
  L2_SLOT_MARKERS,
  applyPresetOverridesToL2,
  L3_SAMPLE_TEMPLATE,
  L4_CHAPTER_TEMPLATE,
  L4_CHAPTER_BEAT_TEMPLATE,
  L4_CONTINUATION_TEMPLATE_V2,
  L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
  L4_OUTLINE_EXPAND_TEMPLATE_V1,
  L4_OUTLINE_REFINE_TEMPLATE_V1,
  L4_OUTLINE_TEMPLATE_V2,
  L4_FUSION_PLAN_TEMPLATE_V1,
  L4_SEQUEL_RECAP_TEMPLATE_V1,
  L4_SEQUEL_SUMMARY_TEMPLATE_V1,
  L4_SEQUEL_THREADS_TEMPLATE_V1,
  L4_STYLE_REVISION_TEMPLATE,
  L4_SUGGEST_TEMPLATES,
  L5_NEGATIVE_ITEMS,
  L5_RULE_IDS,
  L5_RULES,
  L5_SEED_ITEMS,
  L5_VARIANT_COUNTS,
  compactStyleGuard,
  negativeListForWorkSetting,
  renderNegativeListByStrength,
  renderNegativeListByWorkSetting,
  STYLE_PRESETS,
  styleGuardForWorkSetting,
  stylePresetById,
  stylePresetNames,
  detectStyleConflict,
  strengthFromWorkSetting,
  renderTemplate,
  resolveStrengthProfile,
  selectSamplesByStrength,
  STRENGTH_PROFILES,
  structureInstructionFor,
  TemplateRenderError,
  extractTemplateVars,
  validateTemplateContent,
  variableContractOf,
  DATA_VAR_NAMES,
  TEMPLATE_REGISTRY,
  codeTemplateKeys,
  dbTemplateKeys,
  registryOf,
  renderSeedSql,
  renderPromptLayers,
} from './templates';
export type {
  BuiltInTemplate,
  ImitationStrength,
  L4TaskKind,
  L4TaskTemplate,
  SuggestMode,
  DensityPhrase,
  L5Rule,
  L5Tier,
  NegativeListVariant,
  RenderTemplateOptions,
  StrengthProfile,
  StyleGuard,
  StylePreset,
  StylePresetOverride,
  L2Slot,
  TemplateLayerCode,
  TemplateRegistryEntry,
  TemplateRole,
  TemplateSource,
  RenderablePromptLayer,
  StyleConflict,
  TemplateVariableContract,
  TemplateVariableViolation,
  TemplateVars,
} from './templates';

export type { NovelId };
