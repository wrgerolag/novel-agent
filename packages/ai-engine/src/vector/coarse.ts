/**
 * 章节摘要粗召回（ADR-05 三层检索的第一层；POC-01 的 (c) 组）。
 *
 * 摘要为空时不参与候选——`summary` 由档案/摘要任务产出，没有摘要的章节
 * 不能因为「标题差异小」被草率选中（那会把粗召回变成随机过滤器）。
 *
 * 谓词口径：整串 `ILIKE` 只适用于用户手打的关键词。生成期传进来的是章纲整段，
 * 整串永远不会是摘要的子串 → 一层直接失效。所以额外接受 `terms`：
 * 任一词命中即入候选，排序仍用整段查询与摘要的 `word_similarity`。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import { escapeLike, normalizeQuery } from '../sql/like';

/** 词项上限：再多就是拿粗召回当全文扫描用。 */
export const COARSE_MAX_TERMS = 8;

export interface CoarseChapterOptions {
  /** 参考书范围（共享素材池）；空数组 = 无候选。 */
  readonly refIds: readonly string[];
  readonly query: string;
  readonly limit?: number;
  /** 词项（章纲标题/钩子/事件等）；给了任一项即按「或」匹配摘要。 */
  readonly terms?: readonly string[];
}

interface ChapterRow extends Record<string, unknown> {
  id: string;
  chapter_idx: number;
  score: number | string;
}

export async function coarseChapterSearch(
  db: SqlDb,
  options: CoarseChapterOptions,
): Promise<readonly string[]> {
  const query = normalizeQuery(options.query);
  if (query === '') return [];
  const limit = options.limit ?? 10;
  const terms = [...new Set((options.terms ?? []).map((term) => normalizeQuery(term)).filter((term) => term !== ''))].slice(
    0,
    COARSE_MAX_TERMS,
  );

  if (options.refIds.length === 0) return [];
  const params: unknown[] = [options.refIds, escapeLike(query), limit];
  const conditions: string[] = [
    'rch.ref_id = ANY($1::uuid[])',
    'rch.summary IS NOT NULL',
    "rch.summary <> ''",
    // 只召回正文章节（见 0025_ref_chapter_roles.sql）
    "rch.role = 'content'",
  ];
  if (terms.length === 0) {
    // 原口径：整串子串匹配（/search 的关键词行为不变）
    conditions.push("rch.summary ILIKE '%' || $2 || '%' ESCAPE '\\'");
  } else {
    const orParts = ["rch.summary ILIKE '%' || $2 || '%' ESCAPE '\\'"];
    for (const term of terms) {
      params.push(escapeLike(term));
      orParts.push(`rch.summary ILIKE '%' || $${String(params.length)} || '%' ESCAPE '\\'`);
    }
    conditions.push(`(${orParts.join(' OR ')})`);
  }

  const result = await db.query<ChapterRow>(
    `SELECT rch.id AS id, rch.idx AS chapter_idx, word_similarity($2, rch.summary) AS score
       FROM ref_chapters rch
      WHERE ${conditions.join(' AND ')}
      ORDER BY score DESC, rch.idx ASC
      LIMIT $3`,
    params,
  );
  return result.rows.map((row) => row.id);
}
