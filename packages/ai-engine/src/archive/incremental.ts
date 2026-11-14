/**
 * C6 增量抽取的判重与规划（纯函数，零 I/O）。
 *
 * 现状：`archive_extract` 逐章 ≥1 次 LLM，本机 40–100s/章。作者改了一章、
 * 重抽就要把 200 章全部重跑一遍——绝大部分钱花在「没变过的章」上。
 *
 * 增量口径（doc C6）：
 * - **没变**（正文哈希与上一轮收据一致，或版本 id 一致）→ 复用旧档案，不调模型；
 * - **改动 ≤20%**（句段级 diff 的变更字符占比）→ 同样复用：小修小补不值得
 *   重抽整章，档案的实体/世界观不会被 20% 以内的润色推翻；
 * - 其余（新章 / 大改）→ 照常抽取。
 *
 * `content_hash` / `version_id` 由 0067 迁移落在收据上；旧收据两列都是 null，
 * 此时只能判「新章」，历史章一律照抽（宁多抽不错漏）。
 */
'use strict';

import { createHash } from 'node:crypto';

export const REEXTRACT_CHANGE_RATIO = 0.2;

export interface IncrementalChapter {
  readonly chapterNo: number;
  /** 当前正文（用于 diff；调用方只在版本不同时才把旧正文查出来传进来）。 */
  readonly body: string;
  /** 当前版本 id（chapter_versions.id）；拿不到为 null。 */
  readonly versionId: string | null;
}

export interface PreviousExtractionStep {
  readonly chapterNo: number;
  /** 上一轮抽取时的正文哈希（sha256 of trimmed body）；旧收据为 null。 */
  readonly contentHash: string | null;
  /** 上一轮抽取时对应的版本 id；旧收据为 null。 */
  readonly versionId: string | null;
  /**
   * 上一轮抽取时的正文（可选）：传了才能算「改动 ≤20%」这条档；
   * 不传只按 hash / version 判，历史章一律照抽。
   */
  readonly body?: string | null;
}

export type IncrementalDecision = 'extract' | 'reuse';

export interface IncrementalVerdict {
  readonly chapterNo: number;
  readonly decision: IncrementalDecision;
  /** `reuse` 时的依据；`extract` 时为 null。 */
  readonly reason: 'unchanged_hash' | 'unchanged_version' | 'minor_change' | null;
  /** 变更占比（0–1）；只能算 diff 时才有值。 */
  readonly changedRatio: number | null;
}

/** 正文哈希：sha256(body)（与上下文段 contentHash 同一把尺，不 trim）。 */
export function chapterBodyHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

/**
 * 句段级变更占比：inserted + deleted 相对 max(旧, 新) 的比例。
 * 与 core-domain `computeDiffStats` 同一把尺的轻量版——这里只需要一个数字，
 * 不需要把 AI/人工字符分开算，所以自实现而不再拉一个依赖。
 */
export function changedRatio(previous: string, next: string): number {
  if (previous.trim() === '' && next.trim() === '') return 0;
  if (previous.trim() === '') return 1;
  if (next.trim() === '') return 1;
  if (previous === next) return 0;
  const seg = (text: string): string[] => {
    const parts = text.split(/(?<=[。！？；…\n])/u).filter((part) => part.trim() !== '');
    return parts;
  };
  const a = seg(previous);
  const b = seg(next);
  const total = Math.max(a.length, b.length);
  if (total === 0) return 0;
  // LCS（句段级）：几百句的 dp 是 200×200 量级，毫秒级，不值得换算法。
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i]![j] =
        a[i - 1] === b[j - 1]
          ? (dp[i - 1]![j - 1] ?? 0) + 1
          : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0);
    }
  }
  const matched = dp[a.length]![b.length] ?? 0;
  const changedChars = (a.length - matched) + (b.length - matched);
  return Math.min(1, changedChars / total);
}

/**
 * 对本批章逐条判定「抽还是复用」。
 *
 * 纯函数：旧正文由调用方按需查库传入（版本相同直接 reuse，根本不用查旧正文；
 * 版本不同时才查——省钱省在查询顺序上）。判定顺序即优先级：
 * hash 相同 > version 相同 > diff ≤20% > 抽。
 */
export function planIncrementalExtraction(
  chapters: readonly IncrementalChapter[],
  previous: readonly PreviousExtractionStep[],
  input: { readonly changeRatioThreshold?: number } = {},
): readonly IncrementalVerdict[] {
  const threshold = input.changeRatioThreshold ?? REEXTRACT_CHANGE_RATIO;
  const byChapter = new Map(previous.map((step) => [step.chapterNo, step]));
  const verdicts: IncrementalVerdict[] = [];
  for (const chapter of chapters) {
    const prev = byChapter.get(chapter.chapterNo);
    // 上一轮没有 done 收据 → 新章，照抽
    if (prev === undefined) {
      verdicts.push({ chapterNo: chapter.chapterNo, decision: 'extract', reason: null, changedRatio: null });
      continue;
    }
    // 哈希一致 → 没变，复用
    if (prev.contentHash !== null && chapterBodyHash(chapter.body) === prev.contentHash) {
      verdicts.push({
        chapterNo: chapter.chapterNo,
        decision: 'reuse',
        reason: 'unchanged_hash',
        changedRatio: 0,
      });
      continue;
    }
    // 版本 id 一致 → 同一版本，复用（哈希列缺失的旧收据兜底）
    if (prev.versionId !== null && chapter.versionId !== null && prev.versionId === chapter.versionId) {
      verdicts.push({
        chapterNo: chapter.chapterNo,
        decision: 'reuse',
        reason: 'unchanged_version',
        changedRatio: 0,
      });
      continue;
    }
    // 有旧正文 → 算 diff：改动 ≤20% 复用（润色不推翻档案）
    if (prev.body != null && prev.body.trim() !== '') {
      const ratio = changedRatio(prev.body, chapter.body);
      if (ratio <= threshold) {
        verdicts.push({
          chapterNo: chapter.chapterNo,
          decision: 'reuse',
          reason: 'minor_change',
          changedRatio: Math.round(ratio * 1000) / 1000,
        });
        continue;
      }
      verdicts.push({ chapterNo: chapter.chapterNo, decision: 'extract', reason: null, changedRatio: ratio });
      continue;
    }
    // 没有旧正文（旧收据没存 hash 也没有版本 id）→ 宁多抽不错漏
    verdicts.push({ chapterNo: chapter.chapterNo, decision: 'extract', reason: null, changedRatio: null });
  }
  return verdicts;
}

/**
 * C6 抽样：>100 章时文风样本按 1/stride 抽（每 stride 章收 1 章）。
 * 结构化抽取照常全量——人物/世界观漏一条就是档案缺设定；文风是统计口径，
 * 1/5 样本足以稳定估计句长/节奏/对话比，档案 style 体积与 finalizeStyle 开销同步下降。
 */
export const STYLE_SAMPLE_STRIDE_MIN_CHAPTERS = 100;
export const STYLE_SAMPLE_STRIDE = 5;

export function styleSampleStrideFor(totalChapters: number): number {
  // 「>100 章」按字面执行：100 章正好全收，101 章起才抽 1/5
  if (!Number.isFinite(totalChapters) || totalChapters <= STYLE_SAMPLE_STRIDE_MIN_CHAPTERS) return 1;
  return STYLE_SAMPLE_STRIDE;
}
