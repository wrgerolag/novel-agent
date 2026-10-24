/**
 * 确定性校对（批次 6.1）：四类检查的边界与误报控制。
 * 这里钉的是「宁少勿滥」——错字表只收高置信条目，口头禅必须跨章学出来。
 */
import { describe, expect, it } from 'vitest';

import { detectProofreadIssues, learnPetPhrases, TYPO_PAIRS } from './proofread';

describe('错字字典', () => {
  it('命中常见别字并给正确写法与精确 span', () => {
    const body = '他迫不急待地推门，脸上却是一如继往的平静。';
    const issues = detectProofreadIssues(body);
    const typos = issues.filter((issue) => issue.kind === 'typo');
    expect(typos).toHaveLength(2);
    const first = typos.find((issue) => issue.quote === '迫不急待');
    expect(first?.suggestion).toBe('迫不及待');
    expect(body.slice(first?.spanStart ?? 0, first?.spanEnd ?? 0)).toBe('迫不急待');
  });

  it('词表本身没有「错=对」的自反条目', () => {
    for (const pair of TYPO_PAIRS) {
      expect(pair.wrong).not.toBe(pair.right);
      expect(pair.wrong.length).toBeGreaterThan(1);
    }
  });
});

describe('相邻重复与标点', () => {
  it('3 字以上重复片段报 warn，1 字人称重复报 hint', () => {
    const issues = detectProofreadIssues('他走进来他走进来，看见他他还站在原地。');
    expect(issues.some((issue) => issue.kind === 'adjacent_repeat' && issue.severity === 'warn')).toBe(true);
    expect(issues.some((issue) => issue.kind === 'adjacent_repeat' && issue.quote === '他他')).toBe(true);
  });

  it('两个句号不报，三个以上才报（避免误伤个人标点习惯）', () => {
    expect(detectProofreadIssues('他走了。。').some((issue) => issue.kind === 'punctuation_repeat')).toBe(false);
    const issues = detectProofreadIssues('他走了。。。');
    expect(issues.some((issue) => issue.kind === 'punctuation_repeat')).toBe(true);
  });
});

describe('个人口头禅：从作者自己的稿子学', () => {
  it('跨两章以上、总量够大才进入候选', () => {
    const a = '他缓缓抬起头，目光缓缓扫过屋子，缓缓开口。'.repeat(3);
    const b = '她缓缓放下杯子，又缓缓点头。'.repeat(3);
    const phrases = learnPetPhrases([a, b]);
    expect(phrases).toContain('缓缓');
    // 只出现一次的短语不该被当成口头禅
    expect(phrases).not.toContain('屋子');
  });

  it('低样本量不产生候选（单章、次数少）', () => {
    expect(learnPetPhrases(['他缓缓地走。'])).toEqual([]);
  });

  it('本章命中次数低于阈值时不报，高于阈值报一次并带计数', () => {
    const short = detectProofreadIssues('他缓缓点头。', { petPhrases: ['缓缓'] });
    expect(short.some((issue) => issue.kind === 'pet_phrase')).toBe(false);

    const long = detectProofreadIssues(`${'他缓缓点头。'.repeat(4)}${'别的句子。'.repeat(40)}`, {
      petPhrases: ['缓缓'],
    });
    const hit = long.find((issue) => issue.kind === 'pet_phrase');
    expect(hit?.evidence.count).toBe(4);
    expect(long.filter((issue) => issue.kind === 'pet_phrase')).toHaveLength(1);
  });
});
