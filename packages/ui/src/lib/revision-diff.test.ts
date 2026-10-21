/**
 * 修订稿逐段对齐单测（PRD FR-08 v1.3）。
 */
import { describe, expect, it } from 'vitest';
import { composeMerged, diffParagraphs, splitParagraphs, type HunkChoice } from './revision-diff';

describe('段落对齐与合并', () => {
  it('按空行切段并去空段', () => {
    expect(splitParagraphs('第一段。\n\n\n第二段。\n')).toEqual(['第一段。', '第二段。']);
  });

  it('未改段折叠为 same，改动段合并为 hunk', () => {
    const ops = diffParagraphs('A\n\nB\n\nC', 'A\n\nB2\n\nC');
    expect(ops.map((op) => op.kind)).toEqual(['same', 'hunk', 'same']);
    const hunk = ops[1];
    expect(hunk?.kind).toBe('hunk');
    if (hunk?.kind === 'hunk') {
      expect(hunk.original).toEqual(['B']);
      expect(hunk.revised).toEqual(['B2']);
    }
  });

  it('逐段选择：原稿/修稿/手动；未改段必保留', () => {
    const ops = diffParagraphs('A\n\nB\n\nC', 'A\n\nB2\n\nC');
    const hunk = ops.find((op) => op.kind === 'hunk');
    if (hunk === undefined || hunk.kind !== 'hunk') throw new Error('missing hunk');
    const base: Record<string, HunkChoice> = { [hunk.key]: 'original' };
    expect(composeMerged(ops, base, {})).toBe('A\n\nB\n\nC');
    expect(composeMerged(ops, { [hunk.key]: 'revised' }, {})).toBe('A\n\nB2\n\nC');
    expect(composeMerged(ops, { [hunk.key]: 'manual' }, { [hunk.key]: 'B3' })).toBe('A\n\nB3\n\nC');
  });

  it('整段新增/删除也能对齐', () => {
    const added = diffParagraphs('A\n\nC', 'A\n\nB\n\nC');
    expect(added.filter((op) => op.kind === 'hunk')).toHaveLength(1);
    const ops = diffParagraphs('A\n\nB\n\nC', 'A\n\nC');
    const hunk = ops.find((op) => op.kind === 'hunk');
    if (hunk === undefined || hunk.kind !== 'hunk') throw new Error('missing hunk');
    expect(composeMerged(ops, { [hunk.key]: 'revised' }, {})).toBe('A\n\nC');
    expect(composeMerged(ops, { [hunk.key]: 'original' }, {})).toBe('A\n\nB\n\nC');
  });
});
