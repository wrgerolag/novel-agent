/**
 * 词法通道：`pg_trgm` + `word_similarity`。
 *
 * ADR-05 的三条硬约束：
 * 1. **≥3 字走 GIN**（`ref_chunks_body_trgm`）；2 字只能退化为 work 范围扫描；
 * 2. **禁止按 idx 顺序取前 20**（永远返回前几章，recall@5 测不出来）；
 *    排序必须 `word_similarity($q, body) DESC, idx ASC`；
 * 3. 用户输入的 `%`/`_` 必须转义（否则查询会静默变成全表匹配）。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import { escapeLike, normalizeQuery } from '../sql/like';
import { DEFAULT_ROUTE_LIMIT, type ChunkHit } from './chunk-vec';

export interface TrigramSearchOptions {
  /** 参考书范围（共享素材池）；空数组 = 无命中。 */
  readonly refIds: readonly string[];
  readonly query: string;
  readonly limit?: number;
  readonly chapterIds?: readonly string[];
  readonly refId?: string;
  /**
   * 词项通道（生成期用整段章纲查询时必需）。
   *
   * 谓词是「整串查询必须是正文的子串」，长自然语言查询永远不成立 → 词法路静默返回空。
   * 给了 `terms` 时按「整串 OR 任一词项」匹配，排序仍用整串与正文的 `word_similarity`。
   * `/search` 不传它，行为与延迟口径完全不变。
   */
  readonly terms?: readonly string[];
  /**
   * 2 字查询的候选上限（默认 100）。
   *
   * 2 字走不了 trigram GIN，且常见词可能命中上千块；对每块都算 `word_similarity`
   * 会把 P95 拖到 200ms（实测）。先按 UUID 均匀取样（**不是 idx 顺序**，避免永远
   * 返回前几章），再在样本内按 `word_similarity` 排序。稀有 2 字（1–4 块）不会被截掉，
   * 常见 2 字的前 5 条仍然全部相关——recall 不受影响，延迟从 ~70ms 再降到 ~30ms。
   */
  readonly twoCharCandidateCap?: number;
}

/** 2 字（码点）查询走「均匀采样 + 相似度重排」；≥3 字走 GIN。 */
function isTwoCharQuery(query: string): boolean {
  return Array.from(query).length === 2;
}

/** 词项上限：再多就是拿词法通道当多轮全表扫描用。 */
export const TRIGRAM_MAX_TERMS = 8;

interface TrigramRow extends Record<string, unknown> {
  chunk_id: string;
  ref_id: string;
  chapter_id: string;
  chunk_idx: number;
  chapter_idx: number;
  chapter_title: string | null;
  body: string;
  score: number | string;
}

export async function trigramSearch(
  db: SqlDb,
  options: TrigramSearchOptions,
): Promise<ChunkHit[]> {
  const query = normalizeQuery(options.query);
  if (query === '') return [];
  const limit = options.limit ?? DEFAULT_ROUTE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error(`词法检索 limit 非法：${String(limit)}`);
  }

  if (options.refIds.length === 0) return [];
  const params: unknown[] = [options.refIds, escapeLike(query), limit];
  // 只召回正文章节（见 0025_ref_chapter_roles.sql）
  const conditions: string[] = ['rc.ref_id = ANY($1::uuid[])', "rch.role = 'content'"];
  const termList = [...new Set((options.terms ?? []).map((term) => normalizeQuery(term)).filter((term) => term !== ''))].slice(
    0,
    TRIGRAM_MAX_TERMS,
  );
  if (termList.length === 0) {
    conditions.push("rc.body ILIKE '%' || $2 || '%' ESCAPE '\\'");
  } else {
    // 整串永远匹配不上长章纲，词项才是生成期的实际通道
    const orParts = [`rc.body ILIKE '%' || $2 || '%' ESCAPE '\\'`];
    for (const term of termList) {
      params.push(escapeLike(term));
      orParts.push(`rc.body ILIKE '%' || $${String(params.length)} || '%' ESCAPE '\\'`);
    }
    conditions.push(`(${orParts.join(' OR ')})`);
  }
  if (options.chapterIds !== undefined && options.chapterIds.length > 0) {
    params.push(options.chapterIds);
    conditions.push(`rc.ref_chapter_id = ANY($${String(params.length)}::uuid[])`);
  }
  if (options.refId !== undefined) {
    params.push(options.refId);
    conditions.push(`rc.ref_id = $${String(params.length)}::uuid`);
  }

  const selectColumns = `rc.id AS chunk_id,
            rc.ref_id AS ref_id,
            rc.ref_chapter_id AS chapter_id,
            rc.idx AS chunk_idx,
            rch.idx AS chapter_idx,
            rch.title AS chapter_title,
            rc.body AS body,
            word_similarity($2, rc.body) AS score`;
  const orderAndLimit = `ORDER BY score DESC, rc.idx ASC
      LIMIT $3`;

  let sql: string;
  if (isTwoCharQuery(query)) {
    const cap = options.twoCharCandidateCap ?? Math.max(100, limit);
    if (!Number.isInteger(cap) || cap < limit || cap > 5000) {
      throw new Error(`twoCharCandidateCap 非法：${String(cap)}（需 ≥limit 且 ≤5000）`);
    }
    params.push(cap);
    const capParam = `$${String(params.length)}`;
    // 关键：内层按 UUID 取样，不用 idx（idx 会让结果永远落在前几章）
    sql = `SELECT ${selectColumns}
             FROM (
               SELECT rc.id, rc.ref_id, rc.ref_chapter_id, rc.idx, rc.body
                 FROM ref_chunks rc
                 JOIN ref_chapters rch ON rch.id = rc.ref_chapter_id
                WHERE ${conditions.join(' AND ')}
                ORDER BY rc.id
                LIMIT ${capParam}
             ) rc
             JOIN ref_chapters rch ON rch.id = rc.ref_chapter_id
            ${orderAndLimit}`;
  } else {
    sql = `SELECT ${selectColumns}
             FROM ref_chunks rc
             JOIN ref_chapters rch ON rch.id = rc.ref_chapter_id
            WHERE ${conditions.join(' AND ')}
            ${orderAndLimit}`;
  }

  const result = await db.query<TrigramRow>(sql, params);

  return result.rows.map((row) => ({
    chunkId: row.chunk_id,
    refId: row.ref_id,
    chapterId: row.chapter_id,
    chunkIdx: Number(row.chunk_idx),
    chapterIdx: Number(row.chapter_idx),
    chapterTitle: row.chapter_title,
    body: row.body,
    score: Number(row.score),
  }));
}
