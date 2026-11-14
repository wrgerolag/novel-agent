/**
 * C6 增量抽取的判重/抽样单测（纯函数，零 I/O）。
 */
'use strict';

import { describe, expect, it } from 'vitest';

import {
  changedRatio,
  chapterBodyHash,
  planIncrementalExtraction,
  REEXTRACT_CHANGE_RATIO,
  styleSampleStrideFor,
  type IncrementalChapter,
  type PreviousExtractionStep,
} from './incremental';

const chapterOf = (no: number, body: string, versionId: string | null = null): IncrementalChapter => ({
  chapterNo: no,
  body,
  versionId,
});

const prevOf = (no: number, input: Partial<PreviousExtractionStep> = {}): PreviousExtractionStep => ({
  chapterNo: no,
  contentHash: null,
  versionId: null,
  body: null,
  ...input,
});

describe('chapterBodyHash', () => {
  it('同一正文同一哈希；不同正文不同哈希', () => {
    const a = '第一章 雨夜。他推门进去，把伞靠在墙边。';
    expect(chapterBodyHash(a)).toBe(chapterBodyHash(a));
    expect(chapterBodyHash(a)).not.toBe(chapterBodyHash(`${a}\n`));
  });
});

describe('changedRatio', () => {
  it('完全相同 → 0', () => {
    const body = '他说了这句话。她又补了一句。天黑了下来。'.repeat(5);
    expect(changedRatio(body, body)).toBe(0);
  });

  it('完全不同 → 1', () => {
    expect(changedRatio('一。二。三。', '甲。乙。丙。')).toBe(1);
  });

  it('旧文为空 → 1（全新章）', () => {
    expect(changedRatio('', '第一章。正文开始。')).toBe(1);
  });

  it('小改动 → 占比低（≤0.2）', () => {
    const previous = Array.from({ length: 20 }, (_, i) => `第${String(i)}句照抄不动。`).join('');
    const next = `${previous.slice(0, previous.length - 10)}改了最后一句。`;
    const ratio = changedRatio(previous, next);
    expect(ratio).toBeGreaterThan(0);
    expect(ratio).toBeLessThanOrEqual(REEXTRACT_CHANGE_RATIO);
  });

  it('大改（一半句子重写）→ 占比高', () => {
    const half = (prefix: string): string =>
      Array.from({ length: 20 }, (_, i) => `${prefix}${String(i)}句。`).join('');
    const ratio = changedRatio(half('旧'), half('新'));
    expect(ratio).toBeGreaterThan(0.5);
  });
});

describe('planIncrementalExtraction', () => {
  it('新章（上一轮没有收据）→ extract', () => {
    const verdicts = planIncrementalExtraction([chapterOf(1, '全新的一章。')], []);
    expect(verdicts[0]?.decision).toBe('extract');
    expect(verdicts[0]?.reason).toBeNull();
  });

  it('哈希一致 → reuse（不改，不调模型）', () => {
    const body = '这一章没动过。真的没动过。一个字都没动。';
    const verdicts = planIncrementalExtraction(
      [chapterOf(3, body)],
      [prevOf(3, { contentHash: chapterBodyHash(body) })],
    );
    expect(verdicts[0]?.decision).toBe('reuse');
    expect(verdicts[0]?.reason).toBe('unchanged_hash');
    expect(verdicts[0]?.changedRatio).toBe(0);
  });

  it('版本 id 一致（旧收据没存哈希）→ reuse', () => {
    const verdicts = planIncrementalExtraction(
      [chapterOf(4, '正文可能和收据哈希列对不上，但版本一样。', 'v-42')],
      [prevOf(4, { versionId: 'v-42' })],
    );
    expect(verdicts[0]?.decision).toBe('reuse');
    expect(verdicts[0]?.reason).toBe('unchanged_version');
  });

  it('改动 ≤20% → reuse（minor_change）', () => {
    const previous = Array.from({ length: 20 }, (_, i) => `第${String(i)}句照抄不动。`).join('');
    const next = `${previous.slice(0, previous.length - 10)}改了最后一句。`;
    const verdicts = planIncrementalExtraction(
      [chapterOf(5, next)],
      [prevOf(5, { contentHash: chapterBodyHash(`${previous}x`), body: previous })],
    );
    expect(verdicts[0]?.decision).toBe('reuse');
    expect(verdicts[0]?.reason).toBe('minor_change');
    expect(verdicts[0]?.changedRatio).not.toBeNull();
    expect(verdicts[0]?.changedRatio ?? 1).toBeLessThanOrEqual(REEXTRACT_CHANGE_RATIO);
  });

  it('大改 → extract 且带变更占比', () => {
    const half = (prefix: string): string =>
      Array.from({ length: 20 }, (_, i) => `${prefix}${String(i)}句。`).join('');
    const verdicts = planIncrementalExtraction(
      [chapterOf(6, half('新'))],
      [prevOf(6, { contentHash: 'stale', body: half('旧') })],
    );
    expect(verdicts[0]?.decision).toBe('extract');
    expect((verdicts[0]?.changedRatio ?? 0)).toBeGreaterThan(0.5);
  });

  it('旧收据没存哈希也没存版本 → 宁多抽不错漏', () => {
    const verdicts = planIncrementalExtraction(
      [chapterOf(7, '老库的收据什么都没存。')],
      [prevOf(7)],
    );
    expect(verdicts[0]?.decision).toBe('extract');
  });

  it('哈希优先于版本：哈希一致直接复用，不再看版本', () => {
    const body = '同一个正文。';
    const verdicts = planIncrementalExtraction(
      [chapterOf(8, body, 'v-new')],
      [prevOf(8, { contentHash: chapterBodyHash(body), versionId: 'v-old' })],
    );
    expect(verdicts[0]?.reason).toBe('unchanged_hash');
  });
});

describe('styleSampleStrideFor（C6 抽样）', () => {
  it('≤100 章全收（stride=1，行为不变）', () => {
    expect(styleSampleStrideFor(1)).toBe(1);
    expect(styleSampleStrideFor(100)).toBe(1);
  });

  it('>100 章按 1/5 抽', () => {
    expect(styleSampleStrideFor(101)).toBe(5);
    expect(styleSampleStrideFor(200)).toBe(5);
  });

  it('非法输入当全收', () => {
    expect(styleSampleStrideFor(Number.NaN)).toBe(1);
  });
});
