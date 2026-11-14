/**
 * 仿写强度档位口径的单一事实源（P2-7）。
 *
 * 作品设置/存储/UI 用 `light|medium|heavy`，prompt-kit 的历史档位名用 `mid`，
 * 翻译层在 `prompt-kit/templates/strength.ts` 的 `strengthFromWorkSetting`（唯一允许的翻译点）。
 *
 * 样本段数（轻 2 / 中 3 / 重 5）此前在 prompt-kit 的 `STRENGTH_PROFILES.sampleLimit`
 * 与 UI 展示文案的 `SAMPLES` 各写一份，改一处忘另一处就会"设置页写 3 段、实际发 5 段"。
 * 这里收口成一份：两处都从这里读，并由契约测试钉住一致性。
 */
'use strict';

/** 作品设置口径的强度档位。 */
export type WorkImitationStrength = 'light' | 'medium' | 'heavy';

/** 每档注入 L3 的参考样本段数上限。 */
export const IMITATION_SAMPLE_LIMITS: Readonly<Record<WorkImitationStrength, number>> = {
  light: 2,
  medium: 3,
  heavy: 5,
};
