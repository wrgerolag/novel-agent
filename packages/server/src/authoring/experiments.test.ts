/**
 * 实验开关白名单（S-12）的边界。
 *
 * 这一层不测业务效果，只测「能不能写进去」：拼错的键、没登记的键、布尔 vs 字符串、
 * 默认值是否被无意义地存下来。
 */
import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/errors';
import {
  EXPERIMENT_SPECS,
  experimentEnabled,
  experimentValue,
  parseExperiments,
} from './experiments';

describe('实验开关白名单', () => {
  it('登记表里的键不重复、每个都有至少一个取值', () => {
    const keys = EXPERIMENT_SPECS.map((spec) => spec.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const spec of EXPERIMENT_SPECS) {
      expect(spec.values.length).toBeGreaterThan(0);
      expect(spec.description.length).toBeGreaterThan(0);
    }
  });

  it('合法取值原样收下；默认值不落库（存默认等于没关）', () => {
    const parsed = parseExperiments({ chapterBeatRefine: 'on', styleWindowRevise: 'off' });
    expect(parsed.value).toEqual({ chapterBeatRefine: 'on' });
    expect(parsed.cleared).toEqual(['styleWindowRevise']);
  });

  it('未登记的键 → 400，并在提示里列出可用键（拼错不会静默生效）', () => {
    let error: unknown = null;
    try {
      parseExperiments({ chapterBeatRefne: 'on' });
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(ApiError);
    const api = error as ApiError;
    expect(api.httpStatus).toBe(400);
    expect(api.code).toBe('E_VALIDATION');
    expect(api.message).toContain('chapterBeatRefne');
    expect(api.message).toContain('chapterBeatRefine');
  });

  it('取值不在枚举里（含布尔 true）→ 400，一次报全所有问题', () => {
    let error: unknown = null;
    try {
      // 故意传布尔：JSON 里 true 与 'on' 是两回事
      parseExperiments({ chapterBeatRefine: true, diversityGate: 'yes' });
    } catch (cause) {
      error = cause;
    }
    const api = error as ApiError;
    expect(api.httpStatus).toBe(400);
    expect(api.detail?.['errors']).toHaveLength(2);
  });

  it('非对象入参 → 400', () => {
    expect(() => parseExperiments([])).toThrowError(/必须是对象/u);
    expect(() => parseExperiments('on')).toThrowError(/必须是对象/u);
  });

  it('读取：缺省/非法值一律回到默认，未登记的键返回 null', () => {
    expect(experimentValue({}, 'styleWindowRevise')).toBe('off');
    expect(experimentValue({ styleWindowRevise: 'shadow' }, 'styleWindowRevise')).toBe('shadow');
    expect(experimentValue({ styleWindowRevise: '乱写' }, 'styleWindowRevise')).toBe('off');
    expect(experimentValue({}, 'nope')).toBeNull();
    expect(experimentEnabled({ chapterBeatRefine: 'on' }, 'chapterBeatRefine')).toBe(true);
    expect(experimentEnabled({}, 'chapterBeatRefine')).toBe(false);
    // shadow 是「算但不改」，不能当"开启"处理
    expect(experimentEnabled({ styleWindowRevise: 'shadow' }, 'styleWindowRevise')).toBe(true);
    expect(experimentEnabled({ styleWindowRevise: 'off' }, 'styleWindowRevise')).toBe(false);
  });
});
