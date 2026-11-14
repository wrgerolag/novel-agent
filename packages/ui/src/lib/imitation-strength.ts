/**
 * 仿写强度的唯一文案口径。
 *
 * 同一个 `light/medium/heavy` 以前在三个地方三种写法：融合面板写「轻仿写」、
 * 采用通知里裸露 `medium`、设置页写「中（样本 3 段）」。作者刚点完「采用」，
 * 通知里的英文和设置页的中文对不上，就没法确认自己到底选了哪一档。
 *
 * 样本段数是 `prompt-kit` `STRENGTH_PROFILES.sampleLimit` 的既定口径（轻 2 / 中 3 / 重 5），
 * P2-7 起两处都读 shared-types 的 `IMITATION_SAMPLE_LIMITS`，这里只做展示，不再本地抄一份。
 */
import { IMITATION_SAMPLE_LIMITS, type WorkImitationStrength } from '@novel/shared-types';

export type ImitationStrength = WorkImitationStrength;

const NAMES: Readonly<Record<ImitationStrength, string>> = {
  light: '轻',
  medium: '中',
  heavy: '重',
};

const SAMPLES: Readonly<Record<ImitationStrength, number>> = IMITATION_SAMPLE_LIMITS;

function isStrength(value: string): value is ImitationStrength {
  return value === 'light' || value === 'medium' || value === 'heavy';
}

/** 「中（样本 3 段）」；认不出的值原样返回，不假装认识。 */
export function imitationStrengthLabel(value: string): string {
  return isStrength(value) ? `${NAMES[value]}（样本 ${String(SAMPLES[value])} 段）` : value;
}

/** 「中」：用在「建议中档」这类句子里，避免括号套括号。 */
export function imitationStrengthShort(value: string): string {
  return isStrength(value) ? NAMES[value] : value;
}
