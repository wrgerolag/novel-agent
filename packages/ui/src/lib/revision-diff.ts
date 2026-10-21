/**
 * 修稿逐段对齐（PRD v1.3 FR-08 / Pagekin I-05 的规格级实现）。
 *
 * 只做「段落粒度」：按空行切段，未改段折叠，改动段作为一个 hunk 三选一。
 * 对齐用 LCS（精确相等）——章节通常 20–60 段，O(n·m) 足够；不引入第三方 diff 依赖。
 */
'use strict';

export interface ParagraphOpSame {
  readonly kind: 'same';
  readonly text: string;
}

export interface ParagraphOpHunk {
  readonly kind: 'hunk';
  readonly key: string;
  readonly original: readonly string[];
  readonly revised: readonly string[];
}

export type ParagraphOp = ParagraphOpSame | ParagraphOpHunk;

export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n{2,}/u)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '');
}

/** 段落级 LCS 对齐；连续的新增/删除合并成一个 hunk。 */
export function diffParagraphs(originalText: string, revisedText: string): readonly ParagraphOp[] {
  const a = splitParagraphs(originalText);
  const b = splitParagraphs(revisedText);
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i]![j] = a[i - 1] === b[j - 1] ? (dp[i - 1]![j - 1] ?? 0) + 1 : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0);
    }
  }

  const reversed: ParagraphOp[] = [];
  let dels: string[] = [];
  let adds: string[] = [];
  const flush = (): void => {
    if (dels.length === 0 && adds.length === 0) return;
    reversed.push({ kind: 'hunk', key: `h${String(reversed.length)}`, original: dels, revised: adds });
    dels = [];
    adds = [];
  };

  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      flush();
      reversed.push({ kind: 'same', text: a[i - 1] as string });
      i -= 1;
      j -= 1;
    } else if ((dp[i - 1]![j] ?? 0) >= (dp[i]![j - 1] ?? 0)) {
      dels.unshift(a[i - 1] as string);
      i -= 1;
    } else {
      adds.unshift(b[j - 1] as string);
      j -= 1;
    }
  }
  while (i > 0) {
    dels.unshift(a[i - 1] as string);
    i -= 1;
  }
  while (j > 0) {
    adds.unshift(b[j - 1] as string);
    j -= 1;
  }
  flush();
  return reversed.reverse();
}

export type HunkChoice = 'original' | 'revised' | 'manual';

/** 按逐段选择拼出合并正文；manual 为空时回退到修订版。 */
export function composeMerged(
  ops: readonly ParagraphOp[],
  choices: Readonly<Record<string, HunkChoice>>,
  manual: Readonly<Record<string, string>>,
): string {
  const blocks: string[] = [];
  for (const op of ops) {
    if (op.kind === 'same') {
      blocks.push(op.text);
      continue;
    }
    const choice = choices[op.key] ?? 'revised';
    if (choice === 'original') {
      if (op.original.length > 0) blocks.push(op.original.join('\n\n'));
    } else if (choice === 'manual') {
      const text = (manual[op.key] ?? op.revised.join('\n\n')).trim();
      if (text !== '') blocks.push(text);
    } else if (op.revised.length > 0) {
      blocks.push(op.revised.join('\n\n'));
    }
  }
  return blocks.join('\n\n');
}
