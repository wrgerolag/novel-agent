/**
 * 半成品导入一致性规则单测（QA-04 ⑤ / S1-API-03）。
 */
import { describe, expect, it } from 'vitest';
import { detectManuscriptContradictions } from './consistency';
import { generateManuscriptFixture } from './fixture';

describe('detectManuscriptContradictions', () => {
  it('20 章 / 15 万字模板固定检出 12 处矛盾，且与 gold 首末原文一致', () => {
    const fixture = generateManuscriptFixture();
    const issues = detectManuscriptContradictions(fixture.chapters);
    expect(fixture.gold.wordCount).toBeGreaterThanOrEqual(150_000);
    expect(issues).toHaveLength(12);
    expect(fixture.gold.contradictions).toHaveLength(12);
    const normalize = (text: string): string => text.replace(/[。！？!?；;]/gu, '');
    const serialized = normalize(JSON.stringify(issues));
    for (const item of fixture.gold.contradictions) {
      expect(serialized.includes(normalize(item.first.quote))).toBe(true);
      expect(serialized.includes(normalize(item.later.quote))).toBe(true);
    }
    expect(new Set(issues.map((issue) => issue.dimension))).toEqual(
      new Set(['char', 'timeline', 'foreshadow']),
    );
  });

  it('同一取值重复出现不报；填充段落不产生假阳性', () => {
    const issues = detectManuscriptContradictions([
      { chapterNo: 1, title: '一', body: '林晚的头发是黑色。' },
      { chapterNo: 2, title: '二', body: '林晚的头发是黑色。' },
      { chapterNo: 3, title: '三', body: '风从山谷吹来，众人沿着石阶前行。' },
    ]);
    expect(issues).toEqual([]);
  });

  it('死亡后出场定位到后续章节并保留双方证据', () => {
    const issues = detectManuscriptContradictions([
      { chapterNo: 1, title: '一', body: '周沉死了。' },
      { chapterNo: 2, title: '二', body: '周沉推门走进档案馆。' },
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.dimension).toBe('foreshadow');
    expect(issues[0]?.chapterNo).toBe(2);
    expect(issues[0]?.evidence.firstChapterNo).toBe(1);
    expect(issues[0]?.evidence.laterQuote).toContain('推门');
  });

  it('同一章内死亡后出场不误报', () => {
    const issues = detectManuscriptContradictions([
      { chapterNo: 1, title: '一', body: '周沉死了。后来周沉推门走进档案馆。' },
    ]);
    expect(issues).toEqual([]);
  });
});
