/**
 * S3-AI-03 ⑥：风险分与「修改率 / 盲评 / prompt 版本」的关联分析（FR-23 / PRD 附录 H.7）。
 *
 * 目的不是给风险分背书，而是**主动证伪它**：如果分数变了但真人盲评与作者修改率都没动，
 * 就说明分数成了代理指标（AR-14 第 ④ 条推翻条件），必须停止用它驱动 prompt 优化。
 */
'use strict';

export interface StyleCorrelationRow {
  readonly chapterNo: number;
  readonly workId: string;
  readonly score: number;
  readonly band: string;
  /** `segment-lcs-v1` 的作者修改率（0–1）；未定稿章节传 null。 */
  readonly modificationRate: number | null;
  /** 真人盲评 1–5；未评传 null。 */
  readonly blindRating: number | null;
  readonly promptVersion?: string;
}

export interface StyleCorrelationPair {
  readonly metric: 'modificationRate' | 'blindRating';
  readonly n: number;
  /** Spearman 秩相关（−1..1）；样本 <3 为 null。 */
  readonly rho: number | null;
  readonly conclusion: 'pass' | 'observe';
  readonly reason: string;
}

export interface StylePromptGroup {
  readonly promptVersion: string;
  readonly n: number;
  readonly meanScore: number;
  readonly meanModificationRate: number | null;
  readonly meanBlindRating: number | null;
}

export interface StyleCorrelationResult {
  readonly minChapters: number;
  readonly chapters: number;
  readonly withModificationRate: number;
  readonly withBlindRating: number;
  readonly pairs: readonly StyleCorrelationPair[];
  readonly byBand: readonly { band: string; n: number; meanModificationRate: number | null; meanBlindRating: number | null }[];
  readonly byPrompt: readonly StylePromptGroup[];
  /** 分数下降但盲评没起来 = 代理指标风险（必须停止用分数驱动 prompt 优化）。 */
  readonly proxyRisk: boolean;
  readonly proxyNote: string;
  readonly conclusion: 'pass' | 'observe';
}

function ranks(values: readonly number[]): number[] {
  const indexed = values.map((value, index) => ({ value, index }));
  indexed.sort((a, b) => a.value - b.value);
  const out = new Array<number>(values.length).fill(0);
  let cursor = 0;
  while (cursor < indexed.length) {
    let end = cursor;
    while (end + 1 < indexed.length && (indexed[end + 1] as { value: number }).value === (indexed[cursor] as { value: number }).value) {
      end += 1;
    }
    const average = (cursor + end) / 2 + 1;
    for (let index = cursor; index <= end; index += 1) {
      out[(indexed[index] as { index: number }).index] = average;
    }
    cursor = end + 1;
  }
  return out;
}

/** Spearman 秩相关：并列取平均秩，再按皮尔逊算。 */
export function spearman(xs: readonly number[], ys: readonly number[]): number | null {
  if (xs.length !== ys.length || xs.length < 3) return null;
  const a = ranks(xs);
  const b = ranks(ys);
  const n = a.length;
  const meanA = a.reduce((sum, value) => sum + value, 0) / n;
  const meanB = b.reduce((sum, value) => sum + value, 0) / n;
  let covariance = 0;
  let varianceA = 0;
  let varianceB = 0;
  for (let index = 0; index < n; index += 1) {
    const da = (a[index] as number) - meanA;
    const db = (b[index] as number) - meanB;
    covariance += da * db;
    varianceA += da * da;
    varianceB += db * db;
  }
  if (varianceA === 0 || varianceB === 0) return null;
  return Math.round((covariance / Math.sqrt(varianceA * varianceB)) * 10_000) / 10_000;
}

function meanOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10_000) / 10_000;
}

/**
 * 关联分析。最低可接受章数默认 100（PRD「按章比较…样本 ≥100 章」）；
 * 不足一律 observe，不给 pass。
 */
export function correlateStyleScores(
  rows: readonly StyleCorrelationRow[],
  options: { readonly minChapters?: number } = {},
): StyleCorrelationResult {
  const minChapters = options.minChapters ?? 100;
  const pairs: StyleCorrelationPair[] = [];

  for (const metric of ['modificationRate', 'blindRating'] as const) {
    const usable = rows.filter((row) => row[metric] !== null);
    const rho = spearman(usable.map((row) => row.score), usable.map((row) => row[metric] as number));
    pairs.push({
      metric,
      n: usable.length,
      rho,
      conclusion: usable.length >= minChapters && rho !== null ? 'pass' : 'observe',
      reason:
        usable.length < minChapters
          ? `可对比章节 ${String(usable.length)} < ${String(minChapters)}，只观察`
          : rho === null
            ? '一侧取值无变化，秩相关不可算'
            : `实测 ρ=${String(rho)}`,
    });
  }

  const bandGroups = new Map<string, StyleCorrelationRow[]>();
  for (const row of rows) bandGroups.set(row.band, [...(bandGroups.get(row.band) ?? []), row]);
  const byBand = [...bandGroups]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([band, list]) => ({
      band,
      n: list.length,
      meanModificationRate: meanOrNull(list.map((row) => row.modificationRate).filter((value): value is number => value !== null)),
      meanBlindRating: meanOrNull(list.map((row) => row.blindRating).filter((value): value is number => value !== null)),
    }));

  const promptGroups = new Map<string, StyleCorrelationRow[]>();
  for (const row of rows) {
    if (row.promptVersion === undefined) continue;
    promptGroups.set(row.promptVersion, [...(promptGroups.get(row.promptVersion) ?? []), row]);
  }
  const byPrompt: StylePromptGroup[] = [...promptGroups]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([promptVersion, list]) => ({
      promptVersion,
      n: list.length,
      meanScore: Math.round((list.reduce((sum, row) => sum + row.score, 0) / list.length) * 100) / 100,
      meanModificationRate: meanOrNull(list.map((row) => row.modificationRate).filter((value): value is number => value !== null)),
      meanBlindRating: meanOrNull(list.map((row) => row.blindRating).filter((value): value is number => value !== null)),
    }));

  // 代理指标判据：分数最高的 prompt 版本与分数最低的版本比，盲评没有更好。
  let proxyRisk = false;
  let proxyNote = 'prompt 版本样本不足，无法判断分数是否成了代理指标';
  const rated = byPrompt.filter((group) => group.meanBlindRating !== null);
  if (rated.length >= 2) {
    const ordered = [...rated].sort((a, b) => a.meanScore - b.meanScore);
    const low = ordered[0] as StylePromptGroup;
    const high = ordered[ordered.length - 1] as StylePromptGroup;
    if (high.meanScore - low.meanScore >= 5 && (high.meanBlindRating as number) <= (low.meanBlindRating as number)) {
      proxyRisk = true;
      proxyNote =
        `分数最高的版本（${high.promptVersion}，均分 ${String(high.meanScore)}）盲评 ${String(high.meanBlindRating)} ` +
        `不优于分数最低的版本（${low.promptVersion}，均分 ${String(low.meanScore)}，盲评 ${String(low.meanBlindRating)}）：` +
        '分数与真人判断脱钩，应停止用分数驱动 prompt 优化（AR-14 ④）';
    } else {
      proxyNote = `高分版本盲评 ${String(high.meanBlindRating)} 不低于低分版本 ${String(low.meanBlindRating)}，暂无代理指标迹象`;
    }
  }

  return {
    minChapters,
    chapters: rows.length,
    withModificationRate: rows.filter((row) => row.modificationRate !== null).length,
    withBlindRating: rows.filter((row) => row.blindRating !== null).length,
    pairs,
    byBand,
    byPrompt,
    proxyRisk,
    proxyNote,
    conclusion: rows.length >= minChapters ? 'pass' : 'observe',
  };
}

export function renderStyleCorrelationReport(
  input: StyleCorrelationResult,
  meta: { readonly generatedAt: string; readonly corpusHash: string },
): string {
  const lines = [
    '# AI 文风风险关联分析',
    '',
    `生成时间：${meta.generatedAt}`,
    `语料哈希：${meta.corpusHash}`,
    `结论：${input.conclusion}（章节 ${String(input.chapters)} / 最低 ${String(input.minChapters)}）`,
    '',
    '| 对照指标 | 可对比章数 | Spearman ρ | 结论 | 说明 |',
    '|---|---:|---:|---|---|',
    ...input.pairs.map((pair) => `| ${pair.metric} | ${String(pair.n)} | ${String(pair.rho ?? '-')} | ${pair.conclusion} | ${pair.reason} |`),
    '',
    '## 分档对照',
    '',
    '| 分档 | 章数 | 平均修改率 | 平均盲评 |',
    '|---|---:|---:|---:|',
    ...input.byBand.map(
      (row) => `| ${row.band} | ${String(row.n)} | ${String(row.meanModificationRate ?? '-')} | ${String(row.meanBlindRating ?? '-')} |`,
    ),
    '',
    '## prompt 版本对照',
    '',
    input.byPrompt.length === 0
      ? '（无 prompt 版本标注，跳过）'
      : [
          '| 版本 | 章数 | 均分 | 平均修改率 | 平均盲评 |',
          '|---|---:|---:|---:|---:|',
          ...input.byPrompt.map(
            (group) =>
              `| ${group.promptVersion} | ${String(group.n)} | ${String(group.meanScore)} | ${String(group.meanModificationRate ?? '-')} | ${String(group.meanBlindRating ?? '-')} |`,
          ),
        ].join('\n'),
    '',
    `代理指标判据：${input.proxyRisk ? '**命中，需停止用分数驱动 prompt 优化**' : '未命中'} — ${input.proxyNote}`,
    '',
    '> 修改率口径为 `segment-lcs-v1`，盲评为真人 1–5 分；本表只用于写作 skill 优化，不作验收门槛。',
  ];
  return `${lines.join('\n')}\n`;
}
