/**
 * 自有作品正文三轨召回（PRD 7.3-B「召回片段」段 / 架构 §8.1 三层检索的作品侧）。
 *
 * 为什么独立成模块而不改 `hybrid.ts`：那边已过 S1-AI-03 的 9 项检索门禁
 * （延迟/召回/计划/降级），改动它要重跑整套基准；这里的候选集是
 * 「本作品的当前版本」，量级远小于参考书，用同一套 RRF 口径单独实现更安全。
 *
 * 三条口径：
 * 1. **只召回当前版本**：`chapters.current_version_id = chapter_versions.id`，
 *    与 `embedCurrentVersions` 的写入范围一致；被回退的草稿不该当成前文；
 * 2. **排除本章与上一章**：本章自己不算召回，上一章已作为必需段全文注入；
 * 3. **取章尾片段**：`召回片段` 的作用是「前文怎么接」，整章正文进上下文既贵又稀释；
 *    按确定性规则截每章末尾 `snippetChars` 字（无运行期推断）。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import { escapeLike, normalizeQuery } from '../sql/like';
import { toVectorLiteral } from '../sql/vector';
import { assertVectorDim, VECTOR_SQL_TYPE } from './dim';
import { RetrievalError } from './errors';
import { reciprocalRankFusion, type RankedItem, type RankedList } from './rrf';
import { withVectorSession, type IterativeScanMode, type VectorSessionInfo } from './session';

export type WorkRecallRoute = 'vector' | 'trigram' | 'entity';

/** 片段长度：章尾 600 字足以承接钩子，又不至于把预算吃光。 */
export const RECALL_SNIPPET_CHARS = 600;
/** 每路候选上限（与参考书侧同量纲，融合后取 top-k）。 */
export const WORK_ROUTE_LIMIT = 20;
/** 实体路取名上限。 */
const WORK_MAX_NAMES = 5;
const BOOST_FACTOR = 1.2;

export interface WorkRecallHit {
  readonly versionId: string;
  readonly chapterId: string;
  readonly chapterNo: number;
  readonly chapterTitle: string | null;
  /** 章尾片段（`snippetChars` 截断后）。 */
  readonly body: string;
  readonly score: number;
  readonly routes: readonly WorkRecallRoute[];
  readonly boosted: boolean;
}

export interface WorkRecallOptions {
  readonly workId: string;
  readonly query: string;
  /** 词项：整段章纲永远不会是正文的子串，词法与实体两路要靠它。 */
  readonly terms?: readonly string[];
  readonly queryEmbedding?: readonly number[] | null;
  readonly k?: number;
  readonly routeLimit?: number;
  readonly excludeChapterIds?: readonly string[];
  readonly boostTerms?: readonly string[];
  readonly snippetChars?: number;
  readonly efSearch?: number;
  readonly iterativeScan?: IterativeScanMode;
  readonly skipVector?: boolean;
}

export interface WorkRecallResult {
  readonly hits: readonly WorkRecallHit[];
  readonly degraded: boolean;
  readonly entityNames: readonly string[];
  readonly guc: VectorSessionInfo | null;
}

interface VersionRow extends Record<string, unknown> {
  version_id: string;
  chapter_id: string;
  chapter_no: number;
  chapter_title: string | null;
  body: string;
  score: number | string;
}

/** 取章尾片段（纯函数：确定性规则，便于单测与复算）。 */
export function tailSnippet(body: string, snippetChars: number): string {
  const text = body.trim();
  if (text.length <= snippetChars) return text;
  return text.slice(text.length - snippetChars);
}

/** 「当前版本」的范围谓词：所有轨道共用，保证候选集与向量写入口径一致。 */
const CURRENT_VERSION_FROM = `FROM chapter_versions v
             JOIN chapters c ON c.id = v.chapter_id`;

function currentVersionConditions(options: WorkRecallOptions): { sql: string[]; params: unknown[] } {
  const params: unknown[] = [options.workId];
  const conditions = ['c.work_id = $1::uuid', 'c.current_version_id = v.id'];
  const exclude = options.excludeChapterIds ?? [];
  if (exclude.length > 0) {
    params.push(exclude);
    conditions.push(`NOT (c.id = ANY($${String(params.length)}::uuid[]))`);
  }
  return { sql: conditions, params };
}

async function vectorTrack(
  db: SqlDb,
  options: WorkRecallOptions,
  embedding: readonly number[],
  limit: number,
): Promise<{ rows: VersionRow[]; guc: VectorSessionInfo | null }> {
  await assertVectorDim(db, embedding.length);
  const scope = currentVersionConditions(options);
  const conditions = [...scope.sql, "cv.scope = 'work'"];
  const params = [...scope.params, toVectorLiteral(embedding), limit];
  const sql = `SELECT cv.chunk_id AS version_id,
                      c.id AS chapter_id,
                      c.chapter_no AS chapter_no,
                      c.title AS chapter_title,
                      v.body AS body,
                      1 - (cv.embedding <=> $${String(params.length - 1)}::${VECTOR_SQL_TYPE}) AS score
                 FROM chunk_vec cv
                 JOIN chapter_versions v ON v.id = cv.chunk_id
                 JOIN chapters c ON c.id = v.chapter_id
                WHERE ${conditions.join(' AND ')}
                ORDER BY cv.embedding <=> $${String(params.length - 1)}::${VECTOR_SQL_TYPE}
                LIMIT $${String(params.length)}`;
  const countSql = `SELECT count(*)::int AS n
                      FROM chunk_vec cv
                      JOIN chapter_versions v ON v.id = cv.chunk_id
                      JOIN chapters c ON c.id = v.chapter_id
                     WHERE ${conditions.join(' AND ')}`;

  return withVectorSession(
    db,
    {
      ...(options.efSearch === undefined ? {} : { efSearch: options.efSearch }),
      ...(options.iterativeScan === undefined ? {} : { iterativeScan: options.iterativeScan }),
      exact: false,
    },
    async (session, info) => {
      const result = await session.query<VersionRow>(sql, params);
      if (result.rows.length < limit) {
        const count = await session.query<{ n: number }>(countSql, scope.params);
        const scopeRows = Number(count.rows[0]?.n ?? 0);
        if (scopeRows >= limit) {
          throw new RetrievalError(
            'E_RETRIEVAL_SHORTFALL',
            `作品向量 HNSW 返回不足：请求 ${String(limit)} 条，返回 ${String(result.rows.length)} 条，同作品有 ${String(scopeRows)} 条`,
            {
              requestedK: limit,
              returnedN: result.rows.length,
              scopeRows,
              hints: ['check hnsw.iterative_scan（必须同连接 SET 并 SHOW 自证）', 'check hnsw.ef_search'],
            },
          );
        }
      }
      return { rows: result.rows, guc: info };
    },
  );
}

async function lexicalTrack(
  db: SqlDb,
  options: WorkRecallOptions,
  matchers: readonly string[],
  rankingTerm: string,
  limit: number,
): Promise<VersionRow[]> {
  if (matchers.length === 0) return [];
  const scope = currentVersionConditions(options);
  const params = [...scope.params];
  const orParts = matchers.map((term) => {
    params.push(escapeLike(term));
    return `v.body ILIKE '%' || $${String(params.length)} || '%' ESCAPE '\\'`;
  });
  params.push(escapeLike(rankingTerm));
  const scoreTerm = `$${String(params.length)}::text`;
  params.push(limit);

  const sql = `SELECT v.id AS version_id,
                      c.id AS chapter_id,
                      c.chapter_no AS chapter_no,
                      c.title AS chapter_title,
                      v.body AS body,
                      word_similarity(${scoreTerm}, v.body) AS score
                 ${CURRENT_VERSION_FROM}
                WHERE ${scope.sql.join(' AND ')}
                  AND (${orParts.join(' OR ')})
                ORDER BY score DESC, c.chapter_no DESC
                LIMIT $${String(params.length)}`;
  const result = await db.query<VersionRow>(sql, params);
  return result.rows;
}

async function entityNames(db: SqlDb, options: WorkRecallOptions, haystack: string): Promise<string[]> {
  const result = await db.query<{ name: string }>(
    `SELECT name FROM (
        SELECT bc.name AS name
          FROM bible_characters bc
          JOIN story_bible sb ON sb.id = bc.bible_id
         WHERE sb.work_id = $1::uuid
           AND bc.name <> ''
           AND (bc.name ILIKE '%' || $2 || '%' ESCAPE '\\' OR strpos($3, lower(bc.name)) > 0)
        UNION
        SELECT ac.name AS name
          FROM archive_characters ac
          JOIN archives a ON a.id = ac.archive_id
         WHERE a.work_id = $1::uuid
           AND ac.name <> ''
           AND (ac.name ILIKE '%' || $2 || '%' ESCAPE '\\' OR strpos($3, lower(ac.name)) > 0)
     ) matched
     ORDER BY length(name) DESC, name ASC
     LIMIT $4`,
    [
      options.workId,
      escapeLike(options.query),
      haystack,
      WORK_MAX_NAMES,
    ],
  );
  return result.rows.map((row) => row.name);
}

export async function workRecallSearch(
  db: SqlDb,
  options: WorkRecallOptions,
): Promise<WorkRecallResult> {
  const query = normalizeQuery(options.query);
  if (query === '') return { hits: [], degraded: false, entityNames: [], guc: null };

  const k = options.k ?? 8;
  const routeLimit = options.routeLimit ?? WORK_ROUTE_LIMIT;
  const snippetChars = options.snippetChars ?? RECALL_SNIPPET_CHARS;
  const terms = [...new Set((options.terms ?? []).map((term) => normalizeQuery(term)).filter((term) => term !== ''))];
  // 词法与实体两路必须按词项匹配：整段章纲作为「子串」永远不会出现在正文里
  const matchers = [query, ...terms].slice(0, 8);
  const haystack = normalizeQuery([query, ...terms].join(' ')).toLowerCase();

  const embedding = options.queryEmbedding ?? null;
  const vectors =
    embedding === null || options.skipVector === true
      ? Promise.resolve<{ rows: VersionRow[]; guc: VectorSessionInfo | null }>({ rows: [], guc: null })
      : vectorTrack(db, options, embedding, routeLimit);
  const trigrams = lexicalTrack(db, options, matchers, query, routeLimit);
  const entities = entityNames(db, options, haystack).then(async (names) => {
    if (names.length === 0) return { names, rows: [] as VersionRow[] };
    const rows = await lexicalTrack(db, options, names, names[0] ?? query, routeLimit);
    return { names, rows };
  });

  const [vectorResult, trigramRows, entityResult] = await Promise.all([vectors, trigrams, entities]);

  const lists: RankedList<VersionRow>[] = [];
  const push = (route: WorkRecallRoute, rows: readonly VersionRow[]): void => {
    if (rows.length === 0) return;
    lists.push({
      route,
      items: rows.map((row): RankedItem<VersionRow> => ({ id: row.version_id, value: row })),
    });
  };
  push('vector', vectorResult.rows);
  push('trigram', trigramRows);
  push('entity', entityResult.rows);

  const boostTerms = (options.boostTerms ?? []).filter((term) => term !== '');
  const fused = reciprocalRankFusion(lists, {
    limit: k,
    boost: (row) =>
      boostTerms.some((term) => term !== '' && row.body.includes(term)) ? BOOST_FACTOR : 1,
  });

  return {
    hits: fused.map((item) => ({
      versionId: item.value.version_id,
      chapterId: item.value.chapter_id,
      chapterNo: Number(item.value.chapter_no),
      chapterTitle: item.value.chapter_title,
      body: tailSnippet(item.value.body, snippetChars),
      score: item.score,
      routes: item.routes as WorkRecallRoute[],
      boosted: boostTerms.some((term) => term !== '' && item.value.body.includes(term)),
    })),
    degraded: embedding === null || options.skipVector === true,
    entityNames: entityResult.names,
    guc: vectorResult.guc,
  };
}
