/**
 * 长篇改纲分批（S-05）的纯逻辑。
 *
 * 这一层的两个承诺必须能被离线验证：
 * 1. 切批不跨卷界、不超单批上限；
 * 2. 合并时未涉及的章**逐字不变**，越界章不被采信，缺章要报出来。
 */
import { describe, expect, it } from 'vitest';

import type { OutlineChapterInput } from '@novel/storage';

import {
  mergeRefineResults,
  outlineBaselineChars,
  planRefineBatches,
  untouchedChaptersIdentical,
} from './outline-refine-batches';

function chapterOf(chapterNo: number, overrides: Partial<OutlineChapterInput> = {}): OutlineChapterInput {
  return {
    chapterNo,
    title: `第 ${String(chapterNo)} 章`,
    events: [`事件 ${String(chapterNo)}`],
    characters: ['主角'],
    infoGain: `信息 ${String(chapterNo)}`,
    hook: `钩子 ${String(chapterNo)}`,
    wordTarget: 3000,
    function: '推进',
    ...overrides,
  };
}

function range(from: number, to: number): OutlineChapterInput[] {
  const list: OutlineChapterInput[] = [];
  for (let no = from; no <= to; no += 1) list.push(chapterOf(no));
  return list;
}

describe('改纲切批', () => {
  it('600 章按 20 章一批 → 30 批，首尾相接不重叠', () => {
    const batches = planRefineBatches({ chapters: range(1, 600) });
    expect(batches).toHaveLength(30);
    expect(batches[0]).toMatchObject({ startNo: 1, endNo: 20 });
    expect(batches[29]).toMatchObject({ startNo: 581, endNo: 600 });
    for (let index = 1; index < batches.length; index += 1) {
      expect(batches[index]?.startNo).toBe((batches[index - 1]?.endNo ?? 0) + 1);
    }
  });

  it('在卷界处断开：第 1 卷 1–35 章 → 1–20、21–35、36–40', () => {
    const batches = planRefineBatches({
      chapters: range(1, 40),
      volumeRanges: [
        { no: 1, chapterFrom: 1, chapterTo: 35 },
        { no: 2, chapterFrom: 36, chapterTo: 70 },
      ],
    });
    expect(batches.map((batch) => [batch.startNo, batch.endNo])).toEqual([
      [1, 20],
      [21, 35],
      [36, 40],
    ]);
  });

  it('章纲写得长时按字符数提前断批（不是只看章数）', () => {
    const heavy = range(1, 10).map((chapter) =>
      chapterOf(chapter.chapterNo, { events: Array.from({ length: 40 }, (_, i) => `很长的事件描述 ${String(i)}`) }),
    );
    const batches = planRefineBatches({ chapters: heavy, maxChars: 3_000 });
    expect(batches.length).toBeGreaterThan(1);
    // 每批都比上限多出「最后一章」——断批发生在推入之后，这是有意的：
    // 单章本身就超限时也得有批可发，否则会切出空批
    for (const batch of batches) expect(batch.baselineChars).toBeLessThanOrEqual(3_000 + 1_500);
  });

  it('乱序输入也能切（先按章号排序）', () => {
    const shuffled = [chapterOf(3), chapterOf(1), chapterOf(2)];
    const batches = planRefineBatches({ chapters: shuffled, batchSize: 2 });
    expect(batches[0]?.chapters.map((chapter) => chapter.chapterNo)).toEqual([1, 2]);
    expect(batches[1]?.chapters.map((chapter) => chapter.chapterNo)).toEqual([3]);
  });

  it('基线字符数与「进提示词的那份投影」一致：带运行时字段时只算投影', () => {
    const chapters = range(1, 3);
    // 真实记录里还有 id/status 等字段，它们不进提示词，也就不该计入基线
    const withRuntimeFields = chapters.map((chapter) => ({
      ...chapter,
      id: 'x'.repeat(200),
      status: 'confirmed',
    }));
    expect(outlineBaselineChars(withRuntimeFields)).toBeLessThan(JSON.stringify(withRuntimeFields).length);
    expect(outlineBaselineChars(withRuntimeFields)).toBe(outlineBaselineChars(chapters));
    expect(outlineBaselineChars(chapters)).toBeGreaterThan(0);
  });
});

describe('改纲合并', () => {
  it('只采本批区间内的章；未涉及的章逐字不变', () => {
    const base = range(1, 40);
    const updated = range(21, 40).map((chapter) =>
      chapterOf(chapter.chapterNo, { hook: `改过的钩子 ${String(chapter.chapterNo)}` }),
    );
    const result = mergeRefineResults(base, [{ startNo: 21, endNo: 40, chapters: updated }]);

    expect(result.problems).toEqual([]);
    expect(result.touched).toEqual([{ startNo: 21, endNo: 40 }]);
    expect(untouchedChaptersIdentical(base, result.chapters, result.touched)).toBe(true);
    expect(result.chapters.find((chapter) => chapter.chapterNo === 21)?.hook).toBe('改过的钩子 21');
    expect(result.chapters.find((chapter) => chapter.chapterNo === 20)?.hook).toBe('钩子 20');
  });

  it('越界章不被采信（模型顺手扩写后面的章不能进来），并留下问题记录', () => {
    const base = range(1, 20);
    const updated = [...range(10, 20), chapterOf(21, { title: '模型自己加的第 21 章' })];
    const result = mergeRefineResults(base, [{ startNo: 10, endNo: 20, chapters: updated }]);

    expect(result.chapters.map((chapter) => chapter.chapterNo)).toEqual(range(1, 20).map((c) => c.chapterNo));
    expect(result.problems.some((problem) => problem.includes('第 21 章'))).toBe(true);
  });

  it('区间内缺章要报出来（静默留空等于删章）', () => {
    const base = range(1, 20);
    const updated = range(1, 19);
    const result = mergeRefineResults(base, [{ startNo: 1, endNo: 20, chapters: updated }]);
    expect(result.problems.some((problem) => problem.includes('少 1 章'))).toBe(true);
    // 缺的那章保留原样，不会被删掉
    expect(result.chapters).toHaveLength(20);
  });

  it('多批合并后章号连续、无重复', () => {
    const base = range(1, 60);
    const batches = planRefineBatches({ chapters: base });
    const updates = batches.map((batch) => ({
      startNo: batch.startNo,
      endNo: batch.endNo,
      chapters: batch.chapters.map((chapter) => chapterOf(chapter.chapterNo, { title: `修订 ${String(chapter.chapterNo)}` })),
    }));
    const result = mergeRefineResults(base, updates);
    expect(result.chapters.map((chapter) => chapter.chapterNo)).toEqual(
      Array.from({ length: 60 }, (_, index) => index + 1),
    );
    expect(result.problems).toEqual([]);
    expect(result.chapters.every((chapter) => (chapter.title ?? '').startsWith('修订'))).toBe(true);
  });
});
