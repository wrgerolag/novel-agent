/**
 * 仿写强度文案契约（P2-7）：设置页「中（样本 3 段）」里的段数必须来自
 * shared-types 的单一事实源，不能与服务端实际取样本额度漂移。
 */
import { describe, expect, it } from 'vitest';

import { IMITATION_SAMPLE_LIMITS, type WorkImitationStrength } from '@novel/shared-types';

import { imitationStrengthLabel, imitationStrengthShort } from './imitation-strength';

const WORK_STRENGTHS: readonly WorkImitationStrength[] = ['light', 'medium', 'heavy'];

describe('仿写强度文案契约（UI 侧）', () => {
  it.each(WORK_STRENGTHS)('%s 档文案里的样本段数与单一事实源一致', (strength) => {
    expect(imitationStrengthLabel(strength)).toContain(`样本 ${String(IMITATION_SAMPLE_LIMITS[strength])} 段`);
  });

  it('短标签仍是中文单字，认不出的值原样返回', () => {
    expect(imitationStrengthShort('medium')).toBe('中');
    expect(imitationStrengthLabel('whatever')).toBe('whatever');
  });
});
