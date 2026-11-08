/**
 * 「按需检索」装配层的回归锁（B 层）。
 *
 * 这一层最容易出的错是**悄悄改变既有行为**：合并时把基线召回挤掉、
 * 或把组装器的 priority 顺序打乱导致裁剪砍错段。两条都钉在这里。
 */
import { describe, expect, it } from 'vitest';

import type { RetrievalCatalogBook, RetrievalIntent } from '@novel/ai-engine';

import type { ReferencePassage } from './ref-recall';
import { BASELINE_PRIOR, mergePlannedPassages, scopeIntent } from './ref-planning';

function passage(chunkId: string, score: number | undefined, refId = 'ref-a'): ReferencePassage {
  return {
    id: `ref-${chunkId}`,
    content: `正文 ${chunkId}`,
    priority: 1,
    chunkId,
    refId,
    ...(score === undefined ? {} : { score }),
  };
}

const BOOKS: RetrievalCatalogBook[] = [
  { refId: 'ref-a', title: '归塔', chapterTitles: [] },
  { refId: 'ref-b', title: '簪记', chapterTitles: [] },
];

describe('mergePlannedPassages', () => {
  it('基线先验：同等分时基线在前，意图命中不会无故顶掉它', () => {
    const merged = mergePlannedPassages(
      [passage('base-1', 0.03)],
      [[passage('plan-1', 0.03)]],
    );
    expect(merged.map((item) => item.chunkId)).toEqual(['base-1', 'plan-1']);
    expect(BASELINE_PRIOR).toBeGreaterThan(1);
  });

  it('明显更强的意图命中可以进到基线前面（先验不是压制）', () => {
    const merged = mergePlannedPassages(
      [passage('base-1', 0.02)],
      [[passage('plan-1', 0.05)]],
    );
    expect(merged[0]?.chunkId).toBe('plan-1');
  });

  it('同一块被两条查询命中只留一条，取更高的分', () => {
    const merged = mergePlannedPassages(
      [passage('same', 0.01)],
      [[passage('same', 0.09)]],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.score).toBe(0.09);
  });

  it('priority 按合并后的顺序重排（否则裁剪会先砍掉最前面几条）', () => {
    const merged = mergePlannedPassages(
      [passage('a', 0.05), passage('b', 0.04)],
      [[passage('c', 0.01)]],
    );
    expect(merged.map((item) => item.chunkId)).toEqual(['a', 'b', 'c']);
    expect(merged.map((item) => item.priority)).toEqual([3, 2, 1]);
  });

  it('没有分数的条目排在最后且保持原序（降级路径不能把它当 0 分丢掉）', () => {
    const merged = mergePlannedPassages(
      [passage('no-score-1', undefined), passage('no-score-2', undefined)],
      [[passage('scored', 0.001)]],
    );
    expect(merged.map((item) => item.chunkId)).toEqual(['scored', 'no-score-1', 'no-score-2']);
  });

  it('超额时按上限截断', () => {
    const many = Array.from({ length: 20 }, (_unused, index) => passage(`p-${String(index)}`, 0.1));
    expect(mergePlannedPassages(many, [], 3)).toHaveLength(3);
  });

  it('意图召回全空时结果与基线完全一致（不改变既有行为）', () => {
    const baseline = [passage('a', 0.05), passage('b', 0.02)];
    expect(mergePlannedPassages(baseline, [[], []])).toEqual(
      mergePlannedPassages(baseline, []),
    );
  });
});

describe('scopeIntent', () => {
  const intent = (book: string | null): RetrievalIntent => ({
    book,
    query: '雪夜 渡口',
    terms: ['雪夜', '渡口'],
    reason: '',
  });

  it('书名对上 → 只在那本书里检索', () => {
    expect(scopeIntent(intent('簪记'), ['ref-a', 'ref-b'], BOOKS)).toEqual({
      refIds: ['ref-b'],
      book: '簪记',
    });
  });

  it('书名对不上 → 退回全部参与的书，并保留模型原名留痕', () => {
    expect(scopeIntent(intent('无名之书'), ['ref-a', 'ref-b'], BOOKS)).toEqual({
      refIds: ['ref-a', 'ref-b'],
      book: '无名之书',
    });
  });

  it('模型没写书名 → 全部参与的书，book 保持 null', () => {
    expect(scopeIntent(intent(null), ['ref-a'], BOOKS)).toEqual({
      refIds: ['ref-a'],
      book: null,
    });
  });
});
