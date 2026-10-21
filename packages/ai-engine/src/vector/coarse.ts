/**
 * 章节摘要粗召回（ADR-05 三层检索的第一层；POC-01 的 (c) 组）。
 *
 * 摘要为空时不参与候选——`summary` 由档案/摘要任务产出，没有摘要的章节
 * 不能因为「标题差异小」被草率选中（那会把粗召回变成随机过滤器）。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import { escapeLike, normalizeQuery } from '../sql/like';

export interface CoarseChapterOptions {
  readonly workId: string;
  readonly query: string;
  readonly limit?: number;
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
  const result = await db.query<ChapterRow>(
    `SELECT rch.id AS id, rch.idx AS chapter_idx, word_similarity($2, rch.summary) AS score
       FROM ref_chapters rch
       JOIN refs r ON r.id = rch.ref_id
      WHERE r.work_id = $1::uuid
        AND rch.summary IS NOT NULL
        AND rch.summary <> ''
        AND rch.summary ILIKE '%' || $2 || '%' ESCAPE '\\'
      ORDER BY score DESC, rch.idx ASC
      LIMIT $3`,
    [options.workId, escapeLike(query), limit],
  );
  return result.rows.map((row) => row.id);
}
