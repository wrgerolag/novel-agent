/**
 * 向量维度闸门单测（验收⑤：维度不一致必须明确拒绝）。
 */
import { describe, expect, it } from 'vitest';
import { judgeDimensions } from './vector-dim';

describe('judgeDimensions（reindex 维度闸门）', () => {
  it('一致放行', () => {
    expect(judgeDimensions({ sentinelDim: 1024, columnDim: 1024 })).toEqual({ ok: true });
    expect(judgeDimensions({ sentinelDim: 768, columnDim: 768 })).toEqual({ ok: true });
  });

  it('不一致明确拒绝，原因含两个维度值', () => {
    const verdict = judgeDimensions({ sentinelDim: 768, columnDim: 1024 });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toContain('768');
      expect(verdict.reason).toContain('1024');
      expect(verdict.reason).toContain('维度不一致');
    }
  });

  it('半初始化（只有一个维度）拒绝', () => {
    for (const snapshot of [
      { sentinelDim: 1024, columnDim: null },
      { sentinelDim: null, columnDim: 1024 },
    ]) {
      const verdict = judgeDimensions(snapshot);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.reason).toContain('不完整');
    }
  });

  it('全空（schema 未初始化）拒绝并提示', () => {
    const verdict = judgeDimensions({ sentinelDim: null, columnDim: null });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain('未初始化');
  });
});
