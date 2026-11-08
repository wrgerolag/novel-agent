'use strict';

export {
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  L1_SYSTEM_TEMPLATE,
  L2_STYLE_TEMPLATE,
  L3_SAMPLE_TEMPLATE,
  L4_CHAPTER_TEMPLATE,
  L4_CONTINUATION_TEMPLATE_V2,
  L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
  L4_OUTLINE_EXPAND_TEMPLATE_V1,
  L4_OUTLINE_REFINE_TEMPLATE_V1,
  L4_OUTLINE_TEMPLATE_V2,
  L4_FUSION_PLAN_TEMPLATE_V1,
  L4_SEQUEL_RECAP_TEMPLATE_V1,
  L4_SEQUEL_SUMMARY_TEMPLATE_V1,
  L4_SEQUEL_THREADS_TEMPLATE_V1,
  L4_SUGGEST_TEMPLATES,
} from './l1-l5';
export type { BuiltInTemplate, L4TaskKind, L4TaskTemplate, SuggestMode } from './l1-l5';
export {
  L5_NEGATIVE_ITEMS,
  L5_VARIANT_COUNTS,
  negativeListForWorkSetting,
  renderNegativeListByStrength,
  renderNegativeListByWorkSetting,
} from './negative-list';
export { renderTemplate, TemplateRenderError } from './render';
export type { RenderTemplateOptions, TemplateVars } from './render';
export {
  resolveStrengthProfile,
  selectSamplesByStrength,
  STRENGTH_PROFILES,
  strengthFromWorkSetting,
  structureInstructionFor,
} from './strength';
export type { ImitationStrength, NegativeListVariant, StrengthProfile } from './strength';
