/**
 * 长篇改纲分批（S-05）。
 *
 * 问题：L2 修订的输出是**完整大纲**（不是 diff），所以能改多少受「一次调用装得下多少」限制。
 * 24k 字符上限约合 160 章，正好是长篇最需要调整的时候；超了就直接 409，作者只能一章章手改。
 *
 * 做法：按章号把 L2 切成 20 章一批，每批只把**这一批的章纲**当基线交给模型，
 * 回来只接受落在本批区间内的章，合并时未涉及的章**逐字保留原对象**。
 * 合并结果仍然是「一个候选、一个新版本」，不是 N 个半成品版本。
 *
 * 本文件只有纯函数（切批 + 合并 + 校验），模型调用留在 runtime：
 * 这样「切得对不对、合得对不对」可以离线断言，不必真的跑一遍大模型。
 */
'use strict';

import type { OutlineChapterInput, OutlineVolumeRange } from '@novel/storage';

/** 单批章数（与 L2 生成、补缺同口径）。 */
export const REFINE_BATCH_SIZE = 20;

/** 单批基线的字符上限（与 `OUTLINE_REFINE_L2_MAX_CHARS` 同值）。 */
export const REFINE_BATCH_MAX_CHARS = 24_000;

export interface RefineBatch {
  readonly startNo: number;
  readonly endNo: number;
  /** 本批涉及的章（原对象，供拼基线文本）。 */
  readonly chapters: readonly OutlineChapterInput[];
  /** 本批基线的字符数（模型看到的「当前章纲」长度）。 */
  readonly baselineChars: number;
}

/** 只保留会进提示词的字段：与 `buildCurrentOutlineText` 的投影一致，两边口径不能分叉。 */
export function outlineChaptersForPrompt(
  chapters: readonly OutlineChapterInput[],
): readonly Record<string, unknown>[] {
  return chapters.map((chapter) => ({
    chapterNo: chapter.chapterNo,
    title: chapter.title,
    events: chapter.events,
    characters: chapter.characters,
    infoGain: chapter.infoGain,
    hook: chapter.hook,
    function: chapter.function,
    wordTarget: chapter.wordTarget,
  }));
}

export function outlineBaselineChars(chapters: readonly OutlineChapterInput[]): number {
  return JSON.stringify(outlineChaptersForPrompt(chapters)).length;
}

/**
 * 切批：先按章号排序，再按 `batchSize` 分组；如果给了卷界，**在卷界处断开**。
 *
 * 为什么要在卷界断开：一卷的章纲共享同一套事件与节奏，跨卷的一批里模型很容易
 * 把下一卷的核心事件提前用掉（与 L2 生成时的「本卷事件不得在批内完成」同一教训）。
 */
export function planRefineBatches(input: {
  readonly chapters: readonly OutlineChapterInput[];
  readonly volumeRanges?: readonly OutlineVolumeRange[] | undefined;
  readonly batchSize?: number | undefined;
  readonly maxChars?: number | undefined;
}): readonly RefineBatch[] {
  const batchSize = Math.max(1, Math.trunc(input.batchSize ?? REFINE_BATCH_SIZE));
  const maxChars = Math.max(1_000, Math.trunc(input.maxChars ?? REFINE_BATCH_MAX_CHARS));
  const sorted = [...input.chapters].sort((left, right) => left.chapterNo - right.chapterNo);
  const volumeEnds = new Set((input.volumeRanges ?? []).map((range) => range.chapterTo));

  const batches: RefineBatch[] = [];
  let current: OutlineChapterInput[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    const first = current[0];
    const last = current[current.length - 1];
    if (first === undefined || last === undefined) {
      current = [];
      return;
    }
    batches.push({
      startNo: first.chapterNo,
      endNo: last.chapterNo,
      chapters: current,
      baselineChars: outlineBaselineChars(current),
    });
    current = [];
  };

  for (const chapter of sorted) {
    current.push(chapter);
    const atVolumeEnd = volumeEnds.has(chapter.chapterNo);
    // 批内字符超限也断：不然「批」只按章数切，遇到章纲写得长的作品照样超窗
    const overChars = outlineBaselineChars(current) > maxChars;
    if (current.length >= batchSize || atVolumeEnd || overChars) flush();
  }
  flush();
  return batches;
}

export interface RefineBatchUpdate {
  readonly startNo: number;
  readonly endNo: number;
  readonly chapters: readonly OutlineChapterInput[];
}

export interface MergeRefineResult {
  /** 合并后的完整章纲（未涉及的章逐字来自 base）。 */
  readonly chapters: readonly OutlineChapterInput[];
  /** 实际被改动的区间。 */
  readonly touched: readonly { readonly startNo: number; readonly endNo: number }[];
  /** 合并中发现的问题（缺章、越界）；空数组才算干净。 */
  readonly problems: readonly string[];
}

/**
 * 合并各批结果。
 *
 * 三条硬规则：
 * 1. **越界章一律不收**（模型顺手扩写了后面的章，采进去就是重复章号）；
 * 2. 本批区间内的缺章记 problem（静默留空等于把章删了）；
 * 3. 未涉及的章保留 base 的**原对象**，所以「未涉及区间逐字不变」是可以断言的。
 */
export function mergeRefineResults(
  base: readonly OutlineChapterInput[],
  updates: readonly RefineBatchUpdate[],
): MergeRefineResult {
  const merged = new Map<number, OutlineChapterInput>();
  for (const chapter of base) merged.set(chapter.chapterNo, chapter);

  const problems: string[] = [];
  const touched: { startNo: number; endNo: number }[] = [];

  for (const update of updates) {
    const produced = new Map<number, OutlineChapterInput>();
    for (const chapter of update.chapters) {
      if (chapter.chapterNo < update.startNo || chapter.chapterNo > update.endNo) {
        problems.push(
          `第 ${String(chapter.chapterNo)} 章不在本批 ${String(update.startNo)}–${String(update.endNo)} 区间内，已忽略`,
        );
        continue;
      }
      produced.set(chapter.chapterNo, chapter);
    }
    const expected = update.endNo - update.startNo + 1;
    if (produced.size !== expected) {
      const missing: number[] = [];
      for (let chapterNo = update.startNo; chapterNo <= update.endNo; chapterNo += 1) {
        if (!produced.has(chapterNo)) missing.push(chapterNo);
      }
      problems.push(
        `本批 ${String(update.startNo)}–${String(update.endNo)} 少 ${String(missing.length)} 章：${missing.slice(0, 8).join(',')}${missing.length > 8 ? '…' : ''}`,
      );
    }
    for (const [chapterNo, chapter] of produced) merged.set(chapterNo, chapter);
    touched.push({ startNo: update.startNo, endNo: update.endNo });
  }

  const chapters = [...merged.values()].sort((left, right) => left.chapterNo - right.chapterNo);
  return { chapters, touched, problems };
}

/** 未涉及区间是否逐字未变（验收口径；测试与 runtime 都用它）。 */
export function untouchedChaptersIdentical(
  base: readonly OutlineChapterInput[],
  merged: readonly OutlineChapterInput[],
  touched: readonly { readonly startNo: number; readonly endNo: number }[],
): boolean {
  const inTouched = (chapterNo: number): boolean =>
    touched.some((range) => chapterNo >= range.startNo && chapterNo <= range.endNo);
  const afterByNo = new Map(merged.map((chapter) => [chapter.chapterNo, chapter]));
  for (const chapter of base) {
    if (inTouched(chapter.chapterNo)) continue;
    const after = afterByNo.get(chapter.chapterNo);
    if (after === undefined) return false;
    if (JSON.stringify(after) !== JSON.stringify(chapter)) return false;
  }
  return true;
}
