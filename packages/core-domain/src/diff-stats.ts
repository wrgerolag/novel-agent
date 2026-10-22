/**
 * 修改率统计（S2-UI-01 / PRD FR-09）。
 *
 * 口径（**算法版本化**，stats 与 UI 必须同一套）：
 * - 以「句段」为单位（按句末标点/换行切分），对父版本与新版本做 LCS 精确对齐；
 * - `aiCharCount` = 新版本中与父版本完全相同的句段字符数（AI 血统）；
 * - `humanEditChars` = 新版本中未匹配句段的字符数（人工新写）；
 * - `humanEditRatio` = humanEditChars / 新版本总字符数（0–1，保留 4 位）；
 * - 另记 `insertedChars` / `deletedChars`（编辑操作量，供看板展示）。
 *
 * 为什么不是字符级 LCS：3000 字章节的字符级 O(n·m) 是 900 万格，每次保存都算不可接受；
 * 句段级（约 50–200 段）足够稳定且可解释。算法变更必须升 `algorithm` 版本号，
 * 历史 `chapter_versions.diff_stats_json` 按写入时的版本解释。
 */
'use strict';

export const DIFF_STATS_ALGORITHM = 'segment-lcs-v1' as const;

export interface DiffStats {
  readonly algorithm: typeof DIFF_STATS_ALGORITHM;
  readonly aiCharCount: number;
  readonly humanEditChars: number;
  readonly humanEditRatio: number;
  readonly insertedChars: number;
  readonly deletedChars: number;
  readonly segmentCount: number;
}

/** 句段切分：句末标点（。！？；…）后切；换行也切；保留空白外的一切字符。 */
export function splitSegments(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  const segments: string[] = [];
  let current = '';
  for (const char of trimmed) {
    current += char;
    if ('。！？；…\n'.includes(char)) {
      const value = current.trim();
      if (value !== '') segments.push(value);
      current = '';
    }
  }
  const tail = current.trim();
  if (tail !== '') segments.push(tail);
  return segments;
}

function lengthOf(segments: readonly string[]): number {
  return segments.reduce((sum, segment) => sum + segment.length, 0);
}

/** 计算父版本 → 新版本的修改率（父版本为空时视为全人工）。 */
export function computeDiffStats(parentBody: string | null | undefined, nextBody: string): DiffStats {
  const nextSegments = splitSegments(nextBody);
  const nextTotal = lengthOf(nextSegments);
  if (parentBody === null || parentBody === undefined || parentBody.trim() === '') {
    return {
      algorithm: DIFF_STATS_ALGORITHM,
      aiCharCount: 0,
      humanEditChars: nextTotal,
      humanEditRatio: nextTotal === 0 ? 0 : 1,
      insertedChars: nextTotal,
      deletedChars: 0,
      segmentCount: nextSegments.length,
    };
  }

  const parentSegments = splitSegments(parentBody);
  const n = parentSegments.length;
  const m = nextSegments.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i]![j] =
        parentSegments[i - 1] === nextSegments[j - 1]
          ? (dp[i - 1]![j - 1] ?? 0) + 1
          : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0);
    }
  }

  // 回溯：匹配段计 AI 字符；只有新版本侧的未匹配段计人工字符。
  let matchedNextChars = 0;
  let insertedChars = 0;
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (parentSegments[i - 1] === nextSegments[j - 1]) {
      matchedNextChars += (nextSegments[j - 1] as string).length;
      i -= 1;
      j -= 1;
    } else if ((dp[i - 1]![j] ?? 0) >= (dp[i]![j - 1] ?? 0)) {
      i -= 1;
    } else {
      insertedChars += (nextSegments[j - 1] as string).length;
      j -= 1;
    }
  }
  while (j > 0) {
    insertedChars += (nextSegments[j - 1] as string).length;
    j -= 1;
  }

  const matchedParentChars = matchedNextChars;
  const parentTotal = lengthOf(parentSegments);
  const humanEditChars = Math.max(0, nextTotal - matchedNextChars);
  return {
    algorithm: DIFF_STATS_ALGORITHM,
    aiCharCount: matchedNextChars,
    humanEditChars,
    humanEditRatio: nextTotal === 0 ? 0 : Math.round((humanEditChars / nextTotal) * 10_000) / 10_000,
    insertedChars,
    deletedChars: Math.max(0, parentTotal - matchedParentChars),
    segmentCount: nextSegments.length,
  };
}

/** 依修改率推导版本来源标记（FR-09：AI 稿 / 人工稿 / 混合）。 */
export function originForRatio(
  ratio: number,
  fallback: 'human' | 'mixed' | 'import',
): 'ai' | 'human' | 'mixed' | 'import' {
  if (fallback === 'import') return 'import';
  if (ratio <= 0) return 'ai';
  if (ratio >= 0.9999) return 'human';
  return 'mixed';
}
