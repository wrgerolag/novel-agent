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
  /** 参考书范围（共享素材池）；空数组 = 无命中。 */
  readonly refIds: readonly string[];
  /** 仅用于取本作品的圣经/档案实体名；不给 = 实体路跳过（不起作用域过滤）。 */
  readonly workId?: string;
  readonly query: string;
  readonly limit?: number;
  readonly chapterIds?: readonly string[];
  readonly refId?: string;
  readonly maxNames?: number;
  /**
   * 词项（生成期传整段章纲时必需）。
   *
   * 实体名匹配补一个反方向：**查询/词项里包含实体名**。原口径「名字包含整串查询」
   * 只适合用户打关键词（打「沈」命中「沈砚」），章纲整段永远不包含在任何一个名字里，
   * 于是生成期实体路必然为空。用 `strpos` 而不是 `ILIKE`：实体名是数据侧，
   * 名字里出现 `%`/`_` 不能被当成模式。
   */
  readonly terms?: readonly string[];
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
  if (query === '' || options.refIds.length === 0) return { names: [], hits: [] };
  if (options.workId === undefined) return { names: [], hits: [] };
  const maxNames = options.maxNames ?? 5;
  const limit = options.limit ?? DEFAULT_ROUTE_LIMIT;

  const namesResult = await db.query<NameRow>(
    `SELECT name FROM (
        SELECT bc.name AS name
          FROM bible_characters bc
          JOIN story_bible sb ON sb.id = bc.bible_id
         WHERE sb.work_id = $1::uuid
           AND bc.name <> ''
           AND (bc.name ILIKE '%' || $2 || '%' ESCAPE '\\' OR strpos($4, lower(bc.name)) > 0)
        UNION
        SELECT ac.name AS name
          FROM archive_characters ac
          JOIN archives a ON a.id = ac.archive_id
         WHERE a.work_id = $1::uuid
           AND ac.name <> ''
           AND (ac.name ILIKE '%' || $2 || '%' ESCAPE '\\' OR strpos($4, lower(ac.name)) > 0)
     ) matched
     ORDER BY length(name) DESC, name ASC
     LIMIT $3`,
    [
      options.workId,
      escapeLike(query),
      maxNames,
      // 反方向匹配的「串」：整段查询 + 词项，原样小写（strpos 不做模式解析）
      normalizeQuery([query, ...(options.terms ?? [])].join(' ')).toLowerCase(),
    ],
  );
  const names = namesResult.rows.map((row) => row.name);
  if (names.length === 0) return { names: [], hits: [] };

  const byChunk = new Map<string, ChunkHit>();
  for (const name of names) {
    const params: unknown[] = [options.refIds, escapeLike(name), limit];
    const conditions: string[] = [
      'rc.ref_id = ANY($1::uuid[])',
      "rc.body ILIKE '%' || $2 || '%' ESCAPE '\\'",
      // 只召回正文章节（见 0025_ref_chapter_roles.sql）
      "rch.role = 'content'",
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
