'use strict';

import { describe, expect, it } from 'vitest';
import { STALE_REASON_LABELS, staleReasonShort, staleReasonText } from './stale-reason';

/** 与迁移 0051 的 CHECK 值域必须一致，两边各写一套就会有一边永远显示不出文案。 */
const CODES = ['chapter_rollback', 'task_rollback', 'outline_changed', 'setting_changed'] as const;

describe('① 码值全覆盖', () => {
  it('四个原因码都有中文长文案与短文案，不多不少', () => {
    expect(Object.keys(STALE_REASON_LABELS).sort()).toEqual([...CODES].sort());
    for (const code of CODES) {
      expect(staleReasonText(code)).not.toBe('待复核');
      expect(staleReasonShort(code)).not.toBe('待复核');
    }
  });
});

describe('② 缺失与脏值', () => {
  it('没有原因只说「待复核」，不编造一个来源', () => {
    expect(staleReasonText(null)).toBe('待复核');
    expect(staleReasonText(undefined)).toBe('待复核');
    expect(staleReasonText('')).toBe('待复核');
  });

  it('表外的脏值原样带出来，不能被文案洗成正常', () => {
    expect(staleReasonText('设定「林晚」变更，需复核')).toContain('设定「林晚」变更，需复核');
    expect(staleReasonShort('weird_code')).toContain('weird_code');
  });
});
