'use strict';

export {
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  L1_SYSTEM_TEMPLATE,
  L2_STYLE_TEMPLATE,
  L3_SAMPLE_TEMPLATE,
  L4_CHAPTER_TEMPLATE,
} from './l1-l5';
export type { BuiltInTemplate, L4TaskKind, L4TaskTemplate } from './l1-l5';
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
