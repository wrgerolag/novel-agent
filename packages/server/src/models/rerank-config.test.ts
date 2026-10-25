import { describe, expect, it } from 'vitest';

import {
  DEFAULT_RERANK_CANDIDATE_LIMIT,
  MAX_RERANK_CANDIDATE_LIMIT,
  MIN_RERANK_CANDIDATE_LIMIT,
  normalizeRerankCandidateLimit,
  rerankTimeoutMs,
} from './rerank-config';

describe('normalizeRerankCandidateLimit', () => {
  it('缺省 / 非法 → 50', () => {
    for (const raw of [undefined, null, '', 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(normalizeRerankCandidateLimit(raw)).toBe(DEFAULT_RERANK_CANDIDATE_LIMIT);
    }
  });

  it('数字与数字字符串都接受，小数四舍五入', () => {
    expect(normalizeRerankCandidateLimit(30)).toBe(30);
    expect(normalizeRerankCandidateLimit('30')).toBe(30);
    expect(normalizeRerankCandidateLimit(30.6)).toBe(31);
  });

  it('低于 12 / 高于 100 夹紧', () => {
    expect(normalizeRerankCandidateLimit(5)).toBe(MIN_RERANK_CANDIDATE_LIMIT);
    expect(normalizeRerankCandidateLimit(-1)).toBe(MIN_RERANK_CANDIDATE_LIMIT);
    expect(normalizeRerankCandidateLimit(5000)).toBe(MAX_RERANK_CANDIDATE_LIMIT);
  });
});

describe('rerankTimeoutMs', () => {
  it('按 1.5s/条推导，且夹在 20–120s', () => {
    expect(rerankTimeoutMs(12)).toBe(20000);
    expect(rerankTimeoutMs(20)).toBe(30000);
    expect(rerankTimeoutMs(30)).toBe(45000);
    expect(rerankTimeoutMs(50)).toBe(75000);
    expect(rerankTimeoutMs(100)).toBe(120000);
  });
});
