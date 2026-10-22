/**
 * 行级 diff 单测（S2-UI-02：提示词版本对比 / A/B 并排）。
 */
import { describe, expect, it } from 'vitest';
import { diffLines, similarityOf } from './line-diff';

describe('diffLines', () => {
  it('完全相同 → 全 same', () => {
    const rows = diffLines('a\nb\nc', 'a\nb\nc');
    expect(rows.every((row) => row.kind === 'same')).toBe(true);
    expect(similarityOf(rows)).toBe(1);
  });

  it('中间改一行 → 一行 change，其余 same', () => {
    const rows = diffLines('a\nb\nc', 'a\nB2\nc');
    expect(rows.map((row) => row.kind)).toEqual(['same', 'change', 'same']);
    expect(rows[1]).toEqual({ kind: 'change', left: 'b', right: 'B2' });
    expect(similarityOf(rows)).toBeCloseTo(0.6667, 4);
  });

  it('新增行 / 删除行 → 左右空串占位', () => {
    const added = diffLines('a\nc', 'a\nb\nc');
    expect(added.find((row) => row.kind === 'change')).toEqual({ kind: 'change', left: '', right: 'b' });
    const removed = diffLines('a\nb\nc', 'a\nc');
    expect(removed.find((row) => row.kind === 'change')).toEqual({ kind: 'change', left: 'b', right: '' });
  });
});
