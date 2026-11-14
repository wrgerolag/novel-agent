/** P1-D D1：JSON 列解析的三种回落与守卫。 */
import { describe, expect, it, vi } from 'vitest';
import {
  isNumberRecord,
  isPlainObject,
  isStringRecord,
  parseJsonColumn,
} from './json-column';

describe('parseJsonColumn', () => {
  const options = {
    label: 'generations.stage_timings_json',
    guard: isNumberRecord,
    fallback: null,
  } as const;

  it('null/undefined → fallback，且不触发 onInvalid', () => {
    const onInvalid = vi.fn();
    expect(parseJsonColumn(null, { ...options, onInvalid })).toBeNull();
    expect(parseJsonColumn(undefined, { ...options, onInvalid })).toBeNull();
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it('pg 已解析的对象直接过守卫', () => {
    expect(parseJsonColumn({ writerMs: 60_000 }, options)).toEqual({ writerMs: 60_000 });
  });

  it('字符串（旧驱动/人工改库）→ 先 JSON.parse 再守卫', () => {
    expect(parseJsonColumn('{"writerMs":1000}', options)).toEqual({ writerMs: 1000 });
  });

  it('坏 JSON → fallback 并带列名回调', () => {
    const messages: string[] = [];
    expect(parseJsonColumn('{oops', { ...options, onInvalid: (m) => messages.push(m) })).toBeNull();
    expect(messages[0]).toContain('stage_timings_json');
    expect(messages[0]).toContain('JSON');
  });

  it('形状不符（数组/字符串值/标量）→ fallback 并说明实际类型', () => {
    const messages: string[] = [];
    const opts = { ...options, onInvalid: (m: string) => messages.push(m) };
    expect(parseJsonColumn([1, 2], opts)).toBeNull();
    expect(parseJsonColumn({ writerMs: '60s' }, opts)).toBeNull();
    // JSON 合法但不是对象：JSON 字符串 '42' 解析成 number
    expect(parseJsonColumn('42', opts)).toBeNull();
    expect(messages.join('|')).toContain('array');
    expect(messages.join('|')).toContain('object');
    expect(messages.join('|')).toContain('number');
  });

  it('isStringRecord / isPlainObject 的边界', () => {
    expect(isStringRecord({ L1: 'v1' })).toBe(true);
    expect(isStringRecord({ L1: 1 })).toBe(false);
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
  });
});
