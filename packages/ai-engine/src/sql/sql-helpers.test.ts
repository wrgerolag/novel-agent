/** P1-E：sql 层纯函数的边界（此前 3 个文件零测试）。 */
import { describe, expect, it } from 'vitest';
import { escapeLike, normalizeQuery } from './like';
import { cosineSimilarity, l2Normalize, toVectorLiteral } from './vector';

describe('escapeLike / normalizeQuery', () => {
  it('转义 % _ \\ —— 否则「100%」会变成全表匹配', () => {
    expect(escapeLike('100%')).toBe('100\\%');
    expect(escapeLike('a_b')).toBe('a\\_b');
    expect(escapeLike('c:\\tmp')).toBe('c:\\\\tmp');
    expect(escapeLike('普通查询')).toBe('普通查询');
  });

  it('清洗只折叠空白，不改标点（正文匹配要原样）', () => {
    expect(normalizeQuery('  雨  夜  ')).toBe('雨 夜');
    expect(normalizeQuery('“雨夜”，他走了。')).toBe('“雨夜”，他走了。');
    expect(normalizeQuery('\n\t')).toBe('');
  });
});

describe('toVectorLiteral', () => {
  it('量化到 6 位小数并输出 pgvector 文本', () => {
    expect(toVectorLiteral([0.123456789, 1, -0.5])).toBe('[0.123457,1,-0.5]');
  });

  it('空向量与 NaN/Infinity 立即失败（不静默替换成 0）', () => {
    expect(() => toVectorLiteral([])).toThrowError(/维度为 0/u);
    expect(() => toVectorLiteral([0.1, Number.NaN])).toThrowError(/第 1 维/u);
    expect(() => toVectorLiteral([Number.POSITIVE_INFINITY])).toThrowError(/第 0 维/u);
  });
});

describe('l2Normalize / cosineSimilarity', () => {
  it('归一化后模长为 1；全零向量原样返回', () => {
    const normalized = l2Normalize([3, 4]);
    expect(normalized[0]).toBeCloseTo(0.6, 6);
    expect(normalized[1]).toBeCloseTo(0.8, 6);
    expect(l2Normalize([0, 0])).toEqual([0, 0]);
  });

  it('余弦：同向为 1，正交为 0，反向为 -1', () => {
    expect(cosineSimilarity([1, 0], [2, 0])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0], [0, 3])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 6);
  });
});
