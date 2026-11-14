/**
 * 仿写强度样本段数契约（P2-7）。
 *
 * 服务端取样本额度走 `resolveStrengthProfile(...).sampleLimit`，UI 展示文案走
 * `imitationStrengthLabel`；两者此前各写一份 2/3/5，改一处忘另一处就会
 * 「设置页写 3 段、实际发 5 段」。现在两边都读 shared-types 的
 * `IMITATION_SAMPLE_LIMITS`，本测试钉住服务端这一侧没抄错、翻译层没串档。
 */
import { describe, expect, it } from 'vitest';

import { IMITATION_SAMPLE_LIMITS, type WorkImitationStrength } from '@novel/shared-types';

import { resolveStrengthProfile, strengthFromWorkSetting, STRENGTH_PROFILES } from './strength';

const WORK_STRENGTHS: readonly WorkImitationStrength[] = ['light', 'medium', 'heavy'];

describe('仿写强度样本段数契约（服务端侧）', () => {
  it.each(WORK_STRENGTHS)('%s 档经翻译层取到的 sampleLimit 与单一事实源一致', (workStrength) => {
    const profile = resolveStrengthProfile(strengthFromWorkSetting(workStrength));
    expect(profile.sampleLimit).toBe(IMITATION_SAMPLE_LIMITS[workStrength]);
  });

  it('历史档位名 mid 对应作品设置 medium，且额度相同', () => {
    expect(strengthFromWorkSetting('medium')).toBe('mid');
    expect(STRENGTH_PROFILES.mid.sampleLimit).toBe(IMITATION_SAMPLE_LIMITS.medium);
  });

  it('PRD 口径仍是轻 2 / 中 3 / 重 5（改常量须同步改文档与用例）', () => {
    expect(IMITATION_SAMPLE_LIMITS).toEqual({ light: 2, medium: 3, heavy: 5 });
  });
});
