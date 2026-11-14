import { describe, expect, it } from 'vitest';

import type { QaRatingRecord } from '@novel/storage';

import {
  BLIND_PAIR_MIN_CHARS,
  cohenKappa,
  planBlindPairs,
  summarizeBlindReview,
  versionIdFromRef,
  wilsonLowerBound,
} from './blind-review';
import type { BlindPairCandidate } from './blind-review';

function candidate(chapterNo: number, chapterId = `c${String(chapterNo)}`): BlindPairCandidate {
  const filler = '字'.repeat(BLIND_PAIR_MIN_CHARS + 20);
  return {
    chapterId,
    chapterNo,
    ai: { versionId: `ai-${String(chapterNo)}`, body: `AI${filler}` },
    human: { versionId: `hm-${String(chapterNo)}`, body: `人${filler}` },
  };
}

function rating(overrides: Partial<QaRatingRecord>): QaRatingRecord {
  return {
    id: `r-${Math.random().toString(16).slice(2)}`,
    workId: 'w1',
    pairId: 'p1',
    leftRef: 'v:ai-1',
    rightRef: 'v:hm-1',
    winner: 'right',
    confidence: 'medium',
    raterId: 'owner',
    durationMs: 1000,
    leftLabel: 'ai',
    rightLabel: 'human',
    leftScore: 30,
    rightScore: null,
    createdAt: new Date('2026-11-11T00:00:00.000Z'),
    ...overrides,
  };
}

describe('planBlindPairs', () => {
  it('短样本与同一版本被过滤，结果稳定可重复', () => {
    const short: BlindPairCandidate = {
      chapterId: 'c9',
      chapterNo: 9,
      ai: { versionId: 'ai-9', body: '太短了' },
      human: { versionId: 'hm-9', body: '也短' },
    };
    const same: BlindPairCandidate = {
      chapterId: 'c8',
      chapterNo: 8,
      ai: { versionId: 'x', body: '字'.repeat(BLIND_PAIR_MIN_CHARS) },
      human: { versionId: 'x', body: '字'.repeat(BLIND_PAIR_MIN_CHARS) },
    };
    const input = [candidate(1), candidate(2), short, same];
    const first = planBlindPairs(input, { workId: 'w1', limit: 10 });
    const second = planBlindPairs(input, { workId: 'w1', limit: 10 });
    expect(first.total).toBe(2);
    expect(first.skippedShort).toBe(2);
    expect(first.pairs.map((pair) => pair.pairId)).toEqual(second.pairs.map((pair) => pair.pairId));
    expect(first.pairs.map((pair) => pair.leftRef)).toEqual(second.pairs.map((pair) => pair.leftRef));
  });

  it('左右不按「AI 恒在左」摆：有人的位置落在左边', () => {
    const pairs = planBlindPairs(
      Array.from({ length: 12 }, (_, index) => candidate(index + 1)),
      { workId: 'w1', limit: 12 },
    );
    const humansOnLeft = pairs.pairs.filter((pair) => pair.leftRef === `v:hm-${String(pair.chapterNo)}`);
    expect(humansOnLeft.length).toBeGreaterThan(0);
    expect(humansOnLeft.length).toBeLessThan(pairs.pairs.length);
  });

  it('分页切片与总数分开给', () => {
    const pairs = planBlindPairs(
      Array.from({ length: 8 }, (_, index) => candidate(index + 1)),
      { workId: 'w1', limit: 3, offset: 3 },
    );
    expect(pairs.pairs).toHaveLength(3);
    expect(pairs.total).toBe(8);
  });
});

describe('wilsonLowerBound', () => {
  it('60/100 的下限约 50%，与 PRD 的验收线同源', () => {
    expect(wilsonLowerBound(60, 100)).toBeGreaterThan(0.49);
    expect(wilsonLowerBound(60, 100)).toBeLessThan(0.51);
  });

  it('零样本与全胜的边界', () => {
    expect(wilsonLowerBound(0, 0)).toBe(0);
    expect(wilsonLowerBound(0, 20)).toBe(0);
    expect(wilsonLowerBound(20, 20)).toBeLessThan(1);
  });
});

describe('cohenKappa', () => {
  it('两次完全一致 → 1；样本不足 → null', () => {
    const perfect: ('human' | 'ai' | 'tie')[][] = Array.from({ length: 20 }, () => ['human', 'human']);
    expect(cohenKappa(perfect as unknown as readonly (readonly ['human' | 'ai' | 'tie', 'human' | 'ai' | 'tie'])[])).toBe(1);
    expect(cohenKappa([['human', 'human']])).toBeNull();
  });
});

describe('summarizeBlindReview', () => {
  const ratings = [
    ...Array.from({ length: 60 }, () => rating({ pairId: `h-${Math.random().toString(16).slice(2)}` })),
    ...Array.from({ length: 30 }, () =>
      rating({
        pairId: `a-${Math.random().toString(16).slice(2)}`,
        winner: 'left',
        leftScore: 80,
      }),
    ),
    ...Array.from({ length: 10 }, () =>
      rating({ pairId: `t-${Math.random().toString(16).slice(2)}`, winner: 'tie' }),
    ),
  ];

  it('n=100 时给出四个数并判定达标', () => {
    const report = summarizeBlindReview(ratings);
    expect(report.n).toBe(100);
    expect(report.humanWins).toBe(60);
    expect(report.ties).toBe(10);
    expect(report.point).toBe(0.65);
    expect(report.wilsonLower).toBeGreaterThan(0.49);
    expect(report.passes.n).toBe(true);
    expect(report.passes.point).toBe(true);
    expect(report.passes.wilsonLower).toBe(true);
    expect(report.verdict).toContain('达标');
  });

  it('样本不足时明确说还不够，不给达标结论', () => {
    const report = summarizeBlindReview(ratings.slice(0, 10));
    expect(report.passes.n).toBe(false);
    expect(report.verdict).toContain('样本还不够');
  });

  it('标签缺失的旧评分不计入 n，但会记下来', () => {
    const report = summarizeBlindReview([
      rating({ leftLabel: null, rightLabel: null, winner: 'left' }),
      rating({}),
    ]);
    expect(report.n).toBe(1);
    expect(report.ignored).toBe(1);
  });

  it('同一配对评两次会产出重测一致性', () => {
    const twice = [
      ...Array.from({ length: 12 }, (_, index) => rating({ pairId: `same-${String(index)}` })),
      ...Array.from({ length: 12 }, (_, index) => rating({ pairId: `same-${String(index)}` })),
    ];
    const report = summarizeBlindReview(twice);
    expect(report.retestPairs).toBe(12);
    expect(report.kappa).toBe(1);
    expect(report.passes.kappa).toBe(true);
  });
});

describe('versionIdFromRef', () => {
  it('只认 v: 前缀', () => {
    expect(versionIdFromRef('v:abc')).toBe('abc');
    expect(versionIdFromRef('abc')).toBeNull();
  });
});
