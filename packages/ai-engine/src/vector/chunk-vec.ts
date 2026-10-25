/**
 * `chunk_vec` 的读写：向量检索、落库、索引重建。
 *
 * 查询纪律（ADR-05 v1.4）：
 * - HNSW 必须走 `withVectorSession` 的**连接级 SET + SHOW 自证**；
 * - **带 work 过滤的短返回是错误**（`E_RETRIEVAL_SHORTFALL`），不是「结果就这么多」；
 * - 精确扫描对拍必须同时关闭 indexscan/bitmapscan/indexonlyscan，
 *   并用 `EXPLAIN (ANALYZE, FORMAT JSON)` 证明计划里真的是 Seq Scan。
 */
'use strict';

import type { Executor } from '@novel/storage';
import type { SqlDb, SqlSession } from '../sql/db';
import { toVectorLiteral } from '../sql/vector';
import { assertVectorDim, VECTOR_SQL_TYPE } from './dim';
import { RetrievalError } from './errors';
import { withVectorSession, type IterativeScanMode, type VectorSessionInfo } from './session';

export const DEFAULT_ROUTE_LIMIT = 20;
export const HNSW_INDEX_NAME = 'chunk_vec_hnsw';
export const HNSW_INDEX_DEFINITION =
  'USING hnsw (embedding halfvec_cosine_ops) WITH (m = 16, ef_construction = 128)';

export type VectorSearchMode = 'hnsw' | 'exact';

export interface ChunkHit {
  readonly chunkId: string;
  readonly refId: string;
  readonly chapterId: string;
  readonly chunkIdx: number;
  readonly chapterIdx: number;
  readonly chapterTitle: string | null;
  readonly body: string;
  readonly score: number;
}

interface ChunkRow extends Record<string, unknown> {
  chunk_id: string;
  ref_id: string;
  chapter_id: string;
  chunk_idx: number;
  chapter_idx: number;
  chapter_title: string | null;
  body: string;
  score: number | string;
}

interface CountRow extends Record<string, unknown> {
  n: number;
}

export interface VectorSearchOptions {
  readonly workId: string;
  readonly embedding: readonly number[];
  readonly limit?: number;
  readonly efSearch?: number;
  readonly iterativeScan?: IterativeScanMode;
  readonly mode?: VectorSearchMode;
  readonly chapterIds?: readonly string[];
  readonly refId?: string;
  /** 参与融合的书集合（`refs.participate`）；与 `refId` 同时给时取交集语义（两个条件都加）。 */
  readonly refIds?: readonly string[];
}

export interface VectorSearchResult {
  readonly rows: readonly ChunkHit[];
  /** 短返回时实际统计的同 scope 行数；未触发短返回时为 null（省一次 count）。 */
  readonly scopeRows: number | null;
  readonly session: VectorSessionInfo;
}

function assertLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error(`检索 limit 非法：${String(limit)}（允许 1–1000）`);
  }
  return limit;
}

function toHit(row: ChunkRow): ChunkHit {
  return {
    chunkId: row.chunk_id,
    refId: row.ref_id,
    chapterId: row.chapter_id,
    chunkIdx: Number(row.chunk_idx),
    chapterIdx: Number(row.chapter_idx),
    chapterTitle: row.chapter_title,
    body: row.body,
    score: Number(row.score),
  };
}

interface QueryParts {
  readonly sql: string;
  readonly params: unknown[];
  readonly countSql: string;
  readonly countParams: unknown[];
}

/**
 * 构造带 work/ref/章节过滤的向量查询。
 * 过滤条件与 count 必须用同一组谓词——否则「scopeRows ≥ k」的金丝雀会算错。
 */
function buildVectorQuery(options: VectorSearchOptions): QueryParts {
  const limit = assertLimit(options.limit ?? DEFAULT_ROUTE_LIMIT);
  const params: unknown[] = [toVectorLiteral(options.embedding), options.workId, limit];
  const conditions: string[] = ["cv.work_id = $2::uuid", "cv.scope = 'ref'"];
  const countParams: unknown[] = [options.workId];
  const countConditions: string[] = ["cv.work_id = $1::uuid", "cv.scope = 'ref'"];

  if (options.chapterIds !== undefined && options.chapterIds.length > 0) {
    params.push(options.chapterIds);
    conditions.push(`rc.ref_chapter_id = ANY($${String(params.length)}::uuid[])`);
    countParams.push(options.chapterIds);
    countConditions.push(`rc.ref_chapter_id = ANY($${String(countParams.length)}::uuid[])`);
  }
  if (options.refId !== undefined) {
    params.push(options.refId);
    conditions.push(`rc.ref_id = $${String(params.length)}::uuid`);
    countParams.push(options.refId);
    countConditions.push(`rc.ref_id = $${String(countParams.length)}::uuid`);
  }
  if (options.refIds !== undefined) {
    params.push(options.refIds);
    conditions.push(`rc.ref_id = ANY($${String(params.length)}::uuid[])`);
    countParams.push(options.refIds);
    countConditions.push(`rc.ref_id = ANY($${String(countParams.length)}::uuid[])`);
  }

  const sql = `SELECT cv.chunk_id AS chunk_id,
                      rc.ref_id AS ref_id,
                      rc.ref_chapter_id AS chapter_id,
                      rc.idx AS chunk_idx,
                      rch.idx AS chapter_idx,
                      rch.title AS chapter_title,
                      rc.body AS body,
                      1 - (cv.embedding <=> $1::${VECTOR_SQL_TYPE}) AS score
                 FROM chunk_vec cv
                 JOIN ref_chunks rc ON rc.id = cv.chunk_id
                 JOIN ref_chapters rch ON rch.id = rc.ref_chapter_id
                WHERE ${conditions.join(' AND ')}
                ORDER BY cv.embedding <=> $1::${VECTOR_SQL_TYPE}
                LIMIT $3`;

  const countSql = `SELECT count(*)::int AS n
                      FROM chunk_vec cv
                      JOIN ref_chunks rc ON rc.id = cv.chunk_id
                     WHERE ${countConditions.join(' AND ')}`;

  return { sql, params, countSql, countParams };
}

/** 向量检索（默认 HNSW；`mode:'exact'` 用于对拍）。 */
export async function vectorSearch(
  db: SqlDb,
  options: VectorSearchOptions,
): Promise<VectorSearchResult> {
  const limit = assertLimit(options.limit ?? DEFAULT_ROUTE_LIMIT);
  const mode = options.mode ?? 'hnsw';
  await assertVectorDim(db, options.embedding.length);
  const parts = buildVectorQuery({ ...options, limit });

  return withVectorSession(
    db,
    {
      ...(options.efSearch === undefined ? {} : { efSearch: options.efSearch }),
      ...(options.iterativeScan === undefined ? {} : { iterativeScan: options.iterativeScan }),
      exact: mode === 'exact',
    },
    async (session, info) => {
      const result = await session.query<ChunkRow>(parts.sql, parts.params);
      const rows = result.rows.map(toHit);

      if (mode === 'hnsw' && rows.length < limit) {
        const count = await session.query<CountRow>(parts.countSql, parts.countParams);
        const scopeRows = Number(count.rows[0]?.n ?? 0);
        if (scopeRows >= limit) {
          throw new RetrievalError(
            'E_RETRIEVAL_SHORTFALL',
            `HNSW 返回不足：请求 ${String(limit)} 条，返回 ${String(rows.length)} 条，同 scope 有 ${String(scopeRows)} 条`,
            {
              requestedK: limit,
              returnedN: rows.length,
              scopeRows,
              hints: ['check hnsw.iterative_scan（必须同连接 SET 并 SHOW 自证）', 'check hnsw.ef_search'],
            },
          );
        }
        return { rows, scopeRows, session: info };
      }

      return { rows, scopeRows: null, session: info };
    },
  );
}

// ── 执行计划断言（对拍与验收用） ────────────────────────────────────────────

interface PlanNode {
  readonly 'Node Type'?: string;
  readonly 'Index Name'?: string;
  readonly 'Relation Name'?: string;
  readonly Plans?: readonly PlanNode[];
}

export interface PlanReport {
  readonly session: VectorSessionInfo;
  readonly nodeTypes: readonly string[];
  readonly indexNames: readonly string[];
  readonly seqScanRelations: readonly string[];
  readonly plan: unknown;
}

function collectPlan(node: PlanNode, acc: { types: string[]; indexes: string[]; seq: string[] }): void {
  if (node['Node Type'] !== undefined) acc.types.push(node['Node Type']);
  if (node['Index Name'] !== undefined) acc.indexes.push(node['Index Name']);
  if (node['Node Type'] === 'Seq Scan' && node['Relation Name'] !== undefined) {
    acc.seq.push(node['Relation Name']);
  }
  for (const child of node.Plans ?? []) collectPlan(child, acc);
}

/**
 * 在指定会话模式下跑 `EXPLAIN (ANALYZE, FORMAT JSON)`，返回计划摘要。
 * `forceIndex:true` 会关掉 Seq Scan——小表上 planner 本来会选 Seq Scan，
 * 不关就证明不了 cast/opclass 真能命中 HNSW。
 */
export async function explainVectorPlan(
  db: SqlDb,
  options: VectorSearchOptions & { readonly forceIndex?: boolean },
): Promise<PlanReport> {
  const mode = options.mode ?? 'hnsw';
  await assertVectorDim(db, options.embedding.length);
  const parts = buildVectorQuery({ ...options });
  return withVectorSession(
    db,
    {
      ...(options.efSearch === undefined ? {} : { efSearch: options.efSearch }),
      ...(options.iterativeScan === undefined ? {} : { iterativeScan: options.iterativeScan }),
      exact: mode === 'exact',
      ...(options.forceIndex === undefined ? {} : { forceIndex: options.forceIndex }),
    },
    async (session, info) => {
      const result = await session.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${parts.sql}`,
        parts.params,
      );
      const payload = result.rows[0]?.['QUERY PLAN'];
      const first = Array.isArray(payload) ? (payload[0] as { Plan?: PlanNode }) : undefined;
      const root = first?.Plan;
      const acc = { types: [] as string[], indexes: [] as string[], seq: [] as string[] };
      if (root !== undefined) collectPlan(root, acc);
      return {
        session: info,
        nodeTypes: acc.types,
        indexNames: acc.indexes,
        seqScanRelations: acc.seq,
        plan: payload,
      };
    },
  );
}

// ── 写入与索引维护 ──────────────────────────────────────────────────────────

export interface ChunkVectorRow {
  readonly chunkId: string;
  readonly refId: string;
  readonly workId: string;
  readonly embedding: readonly number[];
  readonly modelId?: string | null;
  /**
   * 缺省 `'ref'`（`scope_id = refId`，参考书分块）。
   * 自有作品向量传 `'work'` + `scopeId = chapter_id`：`chunk_id` 多态指向
   * `chapter_versions.id`（`0001_schema_v1.sql` 的既有约定），一个章节只保留当前版本的向量。
   */
  readonly scope?: 'ref' | 'work';
  readonly scopeId?: string;
}

/** 多值 upsert（默认 100 行/批；2560 维的文本字面量很大，批不宜再大）。 */
export async function upsertChunkVectors(
  db: Executor,
  dim: number,
  rows: readonly ChunkVectorRow[],
  options: { batchSize?: number } = {},
): Promise<number> {
  const batchSize = options.batchSize ?? 100;
  let written = 0;

  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const params: unknown[] = [];
    const tuples: string[] = [];
    for (const row of batch) {
      if (row.embedding.length !== dim) {
        throw new RetrievalError(
          'E_VECTOR_DIM_MISMATCH',
          `待写入向量维度 ${String(row.embedding.length)} ≠ 期望 ${String(dim)}（chunk ${row.chunkId}）`,
          { expected: dim, actual: row.embedding.length, chunkId: row.chunkId },
        );
      }
      const base = params.length;
      tuples.push(
        `($${String(base + 1)}::uuid, $${String(base + 2)}::${VECTOR_SQL_TYPE}, $${String(base + 3)}::uuid, $${String(base + 4)}::int, $${String(base + 5)}::text, $${String(base + 6)}::uuid, $${String(base + 7)}::uuid)`,
      );
      params.push(
        row.chunkId,
        toVectorLiteral(row.embedding),
        row.modelId ?? null,
        dim,
        row.scope ?? 'ref',
        row.scopeId ?? row.refId,
        row.workId,
      );
    }
    const result = await db.query(
      `INSERT INTO chunk_vec (chunk_id, embedding, model_id, dim, scope, scope_id, work_id)
         VALUES ${tuples.join(', ')}
         ON CONFLICT (chunk_id) DO UPDATE
           SET embedding = EXCLUDED.embedding,
               model_id = EXCLUDED.model_id,
               dim = EXCLUDED.dim,
               scope = EXCLUDED.scope,
               scope_id = EXCLUDED.scope_id,
               work_id = EXCLUDED.work_id`,
      params,
    );
    written += result.rowCount ?? batch.length;
  }
  return written;
}

/** 删除已不存在的 ref_chunks 对应的向量（重导入章节数变少时）。 */
export async function deleteStaleRefVectors(db: Executor, refId: string): Promise<number> {
  const result = await db.query(
    `DELETE FROM chunk_vec cv
      WHERE cv.scope = 'ref' AND cv.scope_id = $1::uuid
        AND NOT EXISTS (SELECT 1 FROM ref_chunks rc WHERE rc.id = cv.chunk_id)`,
    [refId],
  );
  return result.rowCount ?? 0;
}

/**
 * 删除不属于「各章当前版本」的 work 作用域向量。
 *
 * 召回必须对齐正文现状：被回退或废弃的历史版本留在库里，
 * 会让模型接到一段实际上不存在的前文。每次嵌入后清一次即可收敛。
 */
export async function deleteStaleWorkVectors(db: Executor, workId: string): Promise<number> {
  const result = await db.query(
    `DELETE FROM chunk_vec cv
      WHERE cv.scope = 'work' AND cv.work_id = $1::uuid
        AND NOT EXISTS (
          SELECT 1 FROM chapters c
           WHERE c.work_id = $1::uuid AND c.current_version_id = cv.chunk_id
        )`,
    [workId],
  );
  return result.rowCount ?? 0;
}

export interface IndexInfo {
  readonly exists: boolean;
  readonly valid: boolean;
  readonly definition: string | null;
}

interface IndexRow extends Record<string, unknown> {
  valid: boolean;
  definition: string;
}

export async function vectorIndexInfo(db: Executor): Promise<IndexInfo> {
  const result = await db.query<IndexRow>(
    `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
       FROM pg_index i
      WHERE i.indexrelid = to_regclass($1)`,
    [HNSW_INDEX_NAME],
  );
  const row = result.rows[0];
  if (row === undefined) return { exists: false, valid: false, definition: null };
  return { exists: true, valid: row.valid, definition: row.definition };
}

export async function dropVectorIndex(db: Executor): Promise<void> {
  await db.query(`DROP INDEX IF EXISTS ${HNSW_INDEX_NAME}`);
}

export interface RebuildIndexResult {
  readonly rebuilt: boolean;
  readonly durationMs: number;
  readonly info: IndexInfo;
  readonly maintenanceWorkMem: string | null;
  readonly parallelWorkers: number | null;
}

export interface RebuildIndexOptions {
  readonly concurrently?: boolean;
  readonly force?: boolean;
  /** HNSW 建索引的内存（默认 1GB；默认 64MB 会大量落盘，实测 50k×1024 慢 6 倍）。 */
  readonly maintenanceWorkMem?: string;
  /** 并行建索引 worker 数（默认 min(8, max_worker_processes)；0 = 关闭并行）。 */
  readonly maxParallelWorkers?: number;
}

function hasConnect(db: Executor | SqlDb): db is SqlDb {
  return typeof (db as SqlDb).connect === 'function';
}

async function buildIndex(
  db: Executor,
  options: RebuildIndexOptions,
): Promise<RebuildIndexResult> {
  const startedAt = Date.now();
  const before = await vectorIndexInfo(db);
  if (before.exists && before.valid && options.force !== true) {
    return {
      rebuilt: false,
      durationMs: 0,
      info: before,
      maintenanceWorkMem: null,
      parallelWorkers: null,
    };
  }
  if (before.exists) await dropVectorIndex(db);

  const concurrently = options.concurrently !== false;
  await db.query(
    `CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}${HNSW_INDEX_NAME}
       ON chunk_vec ${HNSW_INDEX_DEFINITION}`,
  );

  const after = await vectorIndexInfo(db);
  if (!after.exists || !after.valid) {
    throw new Error(`HNSW 索引重建失败（存在=${String(after.exists)}，valid=${String(after.valid)}）`);
  }
  return {
    rebuilt: true,
    durationMs: Date.now() - startedAt,
    info: after,
    maintenanceWorkMem: null,
    parallelWorkers: null,
  };
}

/**
 * 重建 HNSW 索引（灌数据流程：先 DROP → 灌 → 本函数）。
 *
 * 如果传入带 `connect()` 的 SqlDb，会在**同一连接**上调高建索引资源：
 * `maintenance_work_mem=1GB` + 并行 worker（默认 64MB 时 5 万块实测 507s，1GB 时约 80s）。
 * `concurrently` 必须为 true 才能在线建；它不能再包事务。
 */
export async function rebuildVectorIndex(
  db: Executor | SqlDb,
  options: RebuildIndexOptions = {},
): Promise<RebuildIndexResult> {
  if (!hasConnect(db)) return buildIndex(db, options);

  const session: SqlSession = await db.connect();
  const maintenanceWorkMem = options.maintenanceWorkMem ?? '1GB';
  let parallelWorkers: number | null = null;
  try {
    try {
      await session.query(`SET maintenance_work_mem = '${maintenanceWorkMem.replace(/'/gu, '')}'`);
      const maxWorkers = await session.query<{ setting: string }>('SHOW max_worker_processes');
      const cap = Math.max(1, Math.min(8, Number.parseInt(maxWorkers.rows[0]?.setting ?? '1', 10)));
      parallelWorkers = Math.max(0, Math.min(options.maxParallelWorkers ?? cap, cap));
      await session.query(`SET max_parallel_maintenance_workers = ${String(parallelWorkers)}`);
    } catch {
      // 调优失败不影响正确性：继续用默认资源建索引
      parallelWorkers = null;
    }

    const result = await buildIndex(session, options);
    return { ...result, maintenanceWorkMem, parallelWorkers };
  } finally {
    await session.query('RESET maintenance_work_mem').catch(() => undefined);
    await session.query('RESET max_parallel_maintenance_workers').catch(() => undefined);
    session.release();
  }
}

/** 索引缺失/失效时才建（启动自检/小库）。 */
export async function ensureVectorIndex(db: Executor): Promise<RebuildIndexResult> {
  return rebuildVectorIndex(db, { concurrently: true, force: false });
}
