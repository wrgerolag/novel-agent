'use strict';

export {
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  L1_SYSTEM_TEMPLATE,
  L2_STYLE_TEMPLATE,
  L2_STYLE_TEMPLATE_V2,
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
} from './l1-l5';
export type { BuiltInTemplate, L4TaskKind, L4TaskTemplate, SuggestMode } from './l1-l5';
export {
  L5_ANCHOR_PAIRS,
  L5_NEGATIVE_ITEMS,
  L5_RULE_IDS,
  L5_RULES,
  L5_SEED_ITEMS,
  L5_VARIANT_COUNTS,
  compactStyleGuard,
  negativeListForWorkSetting,
  renderNegativeListByStrength,
  renderNegativeListByWorkSetting,
  seedQuotaFor,
  styleGuardForWorkSetting,
} from './negative-list';
export type {
  DensityPhrase,
  L5Rule,
  L5Tier,
  NegativeListRenderOptions,
  SeedQuota,
  StyleGuard,
} from './negative-list';
export {
  L2_SLOT_MARKERS,
  STYLE_PRESETS,
  applyPresetOverridesToL2,
  stylePresetById,
  stylePresetNames,
} from './style-presets';
export type { L2Slot, StylePreset, StylePresetOverride } from './style-presets';
// P0-1：风格卡 ↔ 融合方案 冲突检测（观察态，不改生成行为）。
export { detectStyleConflict } from './style-conflict';
export type { StyleConflict } from './style-conflict';
// P1-4：数据/指令隔离（资料进 system 前加声明与围栏）。
export {
  DATA_BLOCK_DECLARATION,
  DATA_BLOCK_END,
  DATA_BLOCK_START,
  DEFAULT_DATA_LABELS,
  renderDataBlock,
  wrapDataVars,
} from './data-fence';
export { renderTemplate, TemplateRenderError } from './render';
export type { RenderTemplateOptions, TemplateVars } from './render';
// P0-2：主链统一 strict 渲染入口。
export { renderPromptLayers } from './render-layers';
export type { RenderablePromptLayer } from './render-layers';
// P0-4：模板变量契约（保存时校验，防止静默丢变量或拼错占位符）。
export {
  extractTemplateVars,
  validateTemplateContent,
  variableContractOf,
} from './variable-contracts';
export type { TemplateVariableContract, TemplateVariableViolation } from './variable-contracts';
// P0-1：模板注册表（key / 槽位 / 变量 / 信任级别 / 输出契约的单一事实源）。
export {
  DATA_VAR_NAMES,
  TEMPLATE_REGISTRY,
  codeTemplateKeys,
  dbTemplateKeys,
  registryOf,
  renderSeedSql,
} from './registry';
export type {
  TemplateLayerCode,
  TemplateRegistryEntry,
  TemplateRole,
  TemplateSource,
} from './registry';
export {
  resolveStrengthProfile,
  selectSamplesByStrength,
  STRENGTH_PROFILES,
  strengthFromWorkSetting,
  structureInstructionFor,
} from './strength';
export type { ImitationStrength, NegativeListVariant, StrengthProfile } from './strength';
