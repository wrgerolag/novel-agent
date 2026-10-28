/**
 * 采样参数解析（网关透传前置）：越界值必须丢掉并回报，不能悄悄发上去，也不能一个坏值炸掉整章生成。
 */
import { describe, expect, it } from 'vitest';
import {
  REPEAT_PENALTY_MAX,
  normalizeSampling,
} from './index';

describe('normalizeSampling', () => {
  it('合法值全部收下（top_p / repeat_penalty / seed / think）', () => {
    const { sampling, dropped } = normalizeSampling({
      top_p: 0.9,
      repeat_penalty: 1.1,
      seed: 7,
      think: 'off',
    });
    expect(sampling).toEqual({ topP: 0.9, repeatPenalty: 1.1, seed: 7, think: 'off' });
    expect(dropped).toEqual([]);
  });

  it('越界与错类型丢掉并回报键名，其余仍生效', () => {
    const { sampling, dropped } = normalizeSampling({
      top_p: 0, // 0 等于退化采样，拒收
      repeat_penalty: REPEAT_PENALTY_MAX + 1,
      seed: 1.5,
      think: 'sometimes',
      other: 'x',
    });
    expect(sampling).toEqual({});
    expect([...dropped].sort()).toEqual(['repeat_penalty', 'seed', 'think', 'top_p']);
  });

  it('空/缺省参数 → 空对象（不发任何采样字段，沿用网关默认）', () => {
    expect(normalizeSampling(null).sampling).toEqual({});
    expect(normalizeSampling(undefined).sampling).toEqual({});
    expect(normalizeSampling({}).dropped).toEqual([]);
  });

  it('think=on 是合法值（关掉与打开都得能显式表达）', () => {
    expect(normalizeSampling({ think: 'on' }).sampling).toEqual({ think: 'on' });
  });
});
