/**
 * 混合检索编排（ADR-05 / §8.1 的三层检索落地）。
 *
 * 三路各自取 top-20 → RRF(k=60) → top-8 → 命中章纲人物/地点 ×1.2。
 * - **向量路**：HNSW（连接级 GUC 自证）；没给查询向量时**显式降级**为词法+实体，
 *   返回 `degraded:true`，绝不假装「向量路已经跑过」；
 * - **词法路**：trgm + `word_similarity`；
 * - **实体路**：档案/圣经实体名 → 正文出现位置（2 字查询的主通道）。
 *
 * `E_RETRIEVAL_SHORTFALL` 只由向量路抛出（ADR-05 金丝雀）；
 * 融合后条数不足 k 是正常语义（库里本来就没有那么多匹配），不报错。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import type { ChunkHit, VectorSearchMode } from './chunk-vec';
import { vectorSearch } from './chunk-vec';
import { entitySearch } from './entity';
import { RetrievalError } from './errors';
import { reciprocalRankFusion, type RankedItem, type RankedList } from './rrf';
import type { IterativeScanMode, VectorSessionInfo } from './session';
import { trigramSearch } from './trigram';

export type RetrievalRoute = 'vector' | 'trigram' | 'entity';

export interface HybridSearchOptions {
  readonly workId: string;
  readonly query: string;
  /** 没有嵌入模型时传 undefined/null → 词法+实体降级。 */
  readonly queryEmbedding?: readonly number[] | null;
  readonly k?: number;
  readonly perRouteLimit?: number;
  readonly efSearch?: number;
  readonly iterativeScan?: IterativeScanMode;
  readonly vectorMode?: VectorSearchMode;
  readonly chapterIds?: readonly string[];
  readonly refId?: string;
  /** 当前章纲命中的人物/地点（融合后加权 1.2）。 */
  readonly boostTerms?: readonly string[];
  /**
   * 词项：只喂给词法与实体两路（整串章纲永远不会是正文/实体名的子串，
   * 不传词项时生成期这两路必然为空）；向量路仍用整串取语义。
   */
  readonly terms?: readonly string[];
  /** 参与融合的书集合（PRD FR-05「参考书数量」的执行位）；不给 = 该作品全部已解析书。 */
  readonly refIds?: readonly string[];
  readonly skipEntity?: boolean;
  /** 显式要求向量路（未给查询向量时抛 E_EMBEDDING_MISSING，而不是降级）。 */
  readonly requireEmbedding?: boolean;
}

export interface HybridHit extends ChunkHit {
  readonly routes: readonly RetrievalRoute[];
  readonly boosted: boolean;
  readonly ranks: Readonly<Record<string, number>>;
}

export interface RouteStat {
  readonly count: number;
  readonly ms: number;
}

export interface HybridTimings {
  readonly vectorMs: number;
  readonly trigramMs: number;
  readonly entityMs: number;
  readonly fusionMs: number;
  readonly totalMs: number;
}

export interface HybridSearchResult {
  readonly hits: readonly HybridHit[];
  readonly degraded: boolean;
  readonly degradedReason: 'E_EMBEDDING_DEGRADED' | null;
  readonly entityNames: readonly string[];
  readonly routes: Readonly<Record<RetrievalRoute, RouteStat>>;
  readonly timings: HybridTimings;
  readonly guc: VectorSessionInfo | null;
}

const BOOST_FACTOR = 1.2;

function now(): number {
  return performance.now();
}

function hasBoostTerm(body: string, terms: readonly string[]): boolean {
  return terms.some((term) => term !== '' && body.includes(term));
}

export async function hybridSearch(
  db: SqlDb,
  options: HybridSearchOptions,
): Promise<HybridSearchResult> {
  const startedAt = now();
  const query = options.query.trim();
  if (query === '') throw new Error('检索 query 不能为空');
  const k = options.k ?? 8;
  const perRouteLimit = options.perRouteLimit ?? 20;
  if (!Number.isInteger(k) || k < 1 || k > 100) throw new Error(`k 非法：${String(k)}`);
  if (!Number.isInteger(perRouteLimit) || perRouteLimit < 1 || perRouteLimit > 100) {
    throw new Error(`perRouteLimit 非法：${String(perRouteLimit)}`);
  }

  const embedding = options.queryEmbedding ?? null;
  if (embedding === null && options.requireEmbedding === true) {
    throw new RetrievalError('E_EMBEDDING_MISSING', '检索需要查询向量，但当前没有可用的嵌入模型', {
      hints: ['在设置中配置 embedding 模型', '或允许检索降级为词法+实体'],
    });
  }

  let vectorResult: Awaited<ReturnType<typeof vectorSearch>> | null = null;
  let vectorMs = 0;
  let trigramHits: readonly ChunkHit[] = [];
  let trigramMs = 0;
  let entityHits: readonly ChunkHit[] = [];
  let entityNames: readonly string[] = [];
  let entityMs = 0;

  const vectorTask =
    embedding === null
      ? Promise.resolve(null)
      : (async () => {
          const start = now();
          const result = await vectorSearch(db, {
            workId: options.workId,
            embedding,
            limit: perRouteLimit,
            ...(options.efSearch === undefined ? {} : { efSearch: options.efSearch }),
            ...(options.iterativeScan === undefined ? {} : { iterativeScan: options.iterativeScan }),
            ...(options.vectorMode === undefined ? {} : { mode: options.vectorMode }),
            ...(options.chapterIds === undefined ? {} : { chapterIds: options.chapterIds }),
            ...(options.refId === undefined ? {} : { refId: options.refId }),
            ...(options.refIds === undefined ? {} : { refIds: options.refIds }),
          });
          vectorMs = now() - start;
          return result;
        })();

  const trigramTask = (async () => {
    const start = now();
    const hits = await trigramSearch(db, {
      workId: options.workId,
      query,
      limit: perRouteLimit,
      ...(options.terms === undefined ? {} : { terms: options.terms }),
      ...(options.chapterIds === undefined ? {} : { chapterIds: options.chapterIds }),
      ...(options.refId === undefined ? {} : { refId: options.refId }),
      ...(options.refIds === undefined ? {} : { refIds: options.refIds }),
    });
    trigramMs = now() - start;
    return hits;
  })();

  const entityTask = (async () => {
    if (options.skipEntity === true) return { names: [] as readonly string[], hits: [] as readonly ChunkHit[] };
    const start = now();
    const result = await entitySearch(db, {
      workId: options.workId,
      query,
      limit: perRouteLimit,
      ...(options.terms === undefined ? {} : { terms: options.terms }),
      ...(options.chapterIds === undefined ? {} : { chapterIds: options.chapterIds }),
      ...(options.refId === undefined ? {} : { refId: options.refId }),
      ...(options.refIds === undefined ? {} : { refIds: options.refIds }),
    });
    entityMs = now() - start;
    return result;
  })();

  const [vector, trigram, entity] = await Promise.all([vectorTask, trigramTask, entityTask]);
  vectorResult = vector;
  trigramHits = trigram;
  entityHits = entity.hits;
  entityNames = entity.names;

  const lists: RankedList<ChunkHit>[] = [];
  if (vectorResult !== null) {
    lists.push({
      route: 'vector',
      items: vectorResult.rows.map((hit): RankedItem<ChunkHit> => ({ id: hit.chunkId, value: hit })),
    });
  }
  if (trigramHits.length > 0) {
    lists.push({
      route: 'trigram',
      items: trigramHits.map((hit) => ({ id: hit.chunkId, value: hit })),
    });
  }
  if (entityHits.length > 0) {
    lists.push({
      route: 'entity',
      items: entityHits.map((hit) => ({ id: hit.chunkId, value: hit })),
    });
  }

  const boostTerms = (options.boostTerms ?? []).filter((term) => term !== '');
  const fusionStart = now();
  const fused = reciprocalRankFusion(lists, {
    limit: k,
    boost: (hit) => (hasBoostTerm(hit.body, boostTerms) ? BOOST_FACTOR : 1),
  });
  const fusionMs = now() - fusionStart;

  const hits: HybridHit[] = fused.map((item) => ({
    ...item.value,
    // 注意：item.value 自带「单路原始分」（余弦/word_similarity），必须用融合分覆盖，
    // 否则 boost 只改了 RRF 排序而调用方看到的仍是原始分（两者量纲也不同）。
    score: item.score,
    routes: item.routes as RetrievalRoute[],
    boosted: hasBoostTerm(item.value.body, boostTerms),
    ranks: item.ranks,
  }));

  return {
    hits,
    degraded: embedding === null,
    degradedReason: embedding === null ? 'E_EMBEDDING_DEGRADED' : null,
    entityNames,
    routes: {
      vector: { count: vectorResult?.rows.length ?? 0, ms: vectorMs },
      trigram: { count: trigramHits.length, ms: trigramMs },
      entity: { count: entityHits.length, ms: entityMs },
    },
    timings: {
      vectorMs,
      trigramMs,
      entityMs,
      fusionMs,
      totalMs: now() - startedAt,
    },
    guc: vectorResult?.session ?? null,
  };
}
