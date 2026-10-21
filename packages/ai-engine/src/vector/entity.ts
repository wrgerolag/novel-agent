/**
 * 实体通道（ADR-05 三轨方案的「主通道」）：2 字人名/地名不靠全文索引。
 *
 * 流程：查询词 → `bible_characters` / `archive_characters` 名称匹配 →
 * 用命中的实体名回到 `ref_chunks` 找出现位置。它解决的是
 * 「2 字查询走不了 trigram GIN，只能全表扫」的结构性弱点。
 *
 * 名字最多取 5 个：每个名字一次 chunk 查询，实体路是补充不是主扫描。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import { escapeLike, normalizeQuery } from '../sql/like';
import { DEFAULT_ROUTE_LIMIT, type ChunkHit } from './chunk-vec';

export interface EntitySearchOptions {
  readonly workId: string;
  readonly query: string;
  readonly limit?: number;
  readonly chapterIds?: readonly string[];
  readonly refId?: string;
  readonly maxNames?: number;
}

export interface EntitySearchResult {
  readonly names: readonly string[];
  readonly hits: readonly ChunkHit[];
}

interface NameRow extends Record<string, unknown> {
  name: string;
}
interface EntityChunkRow extends Record<string, unknown> {
  chunk_id: string;
  ref_id: string;
  chapter_id: string;
  chunk_idx: number;
  chapter_idx: number;
  chapter_title: string | null;
  body: string;
  score: number | string;
}

export async function entitySearch(
  db: SqlDb,
  options: EntitySearchOptions,
): Promise<EntitySearchResult> {
  const query = normalizeQuery(options.query);
  if (query === '') return { names: [], hits: [] };
  const maxNames = options.maxNames ?? 5;
  const limit = options.limit ?? DEFAULT_ROUTE_LIMIT;

  const namesResult = await db.query<NameRow>(
    `SELECT name FROM (
        SELECT bc.name AS name
          FROM bible_characters bc
          JOIN story_bible sb ON sb.id = bc.bible_id
         WHERE sb.work_id = $1::uuid
           AND bc.name ILIKE '%' || $2 || '%' ESCAPE '\\'
        UNION
        SELECT ac.name AS name
          FROM archive_characters ac
          JOIN archives a ON a.id = ac.archive_id
         WHERE a.work_id = $1::uuid
           AND ac.name ILIKE '%' || $2 || '%' ESCAPE '\\'
     ) matched
     ORDER BY length(name) DESC, name ASC
     LIMIT $3`,
    [options.workId, escapeLike(query), maxNames],
  );
  const names = namesResult.rows.map((row) => row.name);
  if (names.length === 0) return { names: [], hits: [] };

  const byChunk = new Map<string, ChunkHit>();
  for (const name of names) {
    const params: unknown[] = [options.workId, escapeLike(name), limit];
    const conditions: string[] = [
      'rc.work_id = $1::uuid',
      "rc.body ILIKE '%' || $2 || '%' ESCAPE '\\'",
    ];
    if (options.chapterIds !== undefined && options.chapterIds.length > 0) {
      params.push(options.chapterIds);
      conditions.push(`rc.ref_chapter_id = ANY($${String(params.length)}::uuid[])`);
    }
    if (options.refId !== undefined) {
      params.push(options.refId);
      conditions.push(`rc.ref_id = $${String(params.length)}::uuid`);
    }

    const result = await db.query<EntityChunkRow>(
      `SELECT rc.id AS chunk_id,
              rc.ref_id AS ref_id,
              rc.ref_chapter_id AS chapter_id,
              rc.idx AS chunk_idx,
              rch.idx AS chapter_idx,
              rch.title AS chapter_title,
              rc.body AS body,
              word_similarity($2, rc.body) AS score
         FROM ref_chunks rc
         JOIN ref_chapters rch ON rch.id = rc.ref_chapter_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY score DESC, rc.idx ASC
        LIMIT $3`,
      params,
    );

    for (const row of result.rows) {
      if (byChunk.has(row.chunk_id)) continue;
      byChunk.set(row.chunk_id, {
        chunkId: row.chunk_id,
        refId: row.ref_id,
        chapterId: row.chapter_id,
        chunkIdx: Number(row.chunk_idx),
        chapterIdx: Number(row.chapter_idx),
        chapterTitle: row.chapter_title,
        body: row.body,
        score: Number(row.score),
      });
    }
  }

  const hits = [...byChunk.values()]
    .sort((a, b) => (b.score === a.score ? a.chunkIdx - b.chunkIdx : b.score - a.score))
    .slice(0, limit);
  return { names, hits };
}
