/**
 * 行级 diff（S2-UI-02：提示词版本对比 / A/B 并排）。
 *
 * 输入两段文本，按行做 LCS，输出左右两侧的对齐行：
 * - same：两边相同；
 * - change：一侧或两侧不同（空字符串表示该侧缺行）。
 *
 * 与 `revision-diff`（句段级、用于正文修稿）分开：提示词是配置文本，按行对齐更直观。
 */
'use strict';

export interface LineDiffRow {
  readonly kind: 'same' | 'change';
  readonly left: string;
  readonly right: string;
}

export function diffLines(leftText: string, rightText: string): readonly LineDiffRow[] {
  const left = leftText.split('\n');
  const right = rightText.split('\n');
  const n = left.length;
  const m = right.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i]![j] =
        left[i - 1] === right[j - 1]
          ? (dp[i - 1]![j - 1] ?? 0) + 1
          : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0);
    }
  }

  const reversed: LineDiffRow[] = [];
  let deletes: string[] = [];
  let inserts: string[] = [];
  const flush = (): void => {
    if (deletes.length === 0 && inserts.length === 0) return;
    const rows = Math.max(deletes.length, inserts.length);
    for (let index = 0; index < rows; index += 1) {
      reversed.push({
        kind: 'change',
        left: deletes[index] ?? '',
        right: inserts[index] ?? '',
      });
    }
    deletes = [];
    inserts = [];
  };

  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (left[i - 1] === right[j - 1]) {
      flush();
      reversed.push({ kind: 'same', left: left[i - 1] as string, right: right[j - 1] as string });
      i -= 1;
      j -= 1;
    } else if ((dp[i - 1]![j] ?? 0) >= (dp[i]![j - 1] ?? 0)) {
      deletes.unshift(left[i - 1] as string);
      i -= 1;
    } else {
      inserts.unshift(right[j - 1] as string);
      j -= 1;
    }
  }
  while (i > 0) {
    deletes.unshift(left[i - 1] as string);
    i -= 1;
  }
  while (j > 0) {
    inserts.unshift(right[j - 1] as string);
    j -= 1;
  }
  flush();
  return reversed;
}

/** 两侧相同行数占比（0–1，用于「相似度」提示）。 */
export function similarityOf(rows: readonly LineDiffRow[]): number {
  if (rows.length === 0) return 1;
  const same = rows.filter((row) => row.kind === 'same').length;
  return Math.round((same / rows.length) * 10_000) / 10_000;
}
