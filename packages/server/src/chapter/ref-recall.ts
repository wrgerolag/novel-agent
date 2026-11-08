/**
 * 生成期参考书召回（PRD 7.3-B 的「参考书片段」段 + 架构 §8.1 三层检索）。
 *
 * 三条口径：
 * 1. **失败只降级**（与记忆官同一条铁律）：嵌入、粗召回、混合检索任何一步出错，
 *    本模块返回空段落 + 留痕，绝不把异常抛进章节生成；
 * 2. **粗召回不独占**：`ref_chapters.summary` 为空（多数存量书）时 `coarseChapterSearch`
 *    返回空集，此时直接走全量混合检索；摘要命中但结果太少时再补一次全量并集，
 *    避免「摘要质量不齐 → 召回被章筛空」；
 * 3. **上限与预算同口径**：`REFERENCE_MAX_ITEMS` 必须等于 `BUDGET_SPECS.reference.maxCount`，
 *    否则取 20 条只会被组装器按 max-count 裁到 12 条，白烧一次检索。
 */
'use strict';

import {
  asSqlDb,
  coarseChapterSearch,
  embedQuery,
  hybridSearch,
  type EmbeddingProvider,
  type HybridHit,
  type RerankProvider,
  type SqlDb,
} from '@novel/ai-engine';
import type { PgPool } from '@novel/storage';

import { normalizeRerankCandidateLimit } from '../models/rerank-config';

/** 与 `context/budget.ts` 的 `BUDGET_SPECS.reference.maxCount` 同口径。 */
export const REFERENCE_MAX_ITEMS = 12;
/** 粗召回候选章上限（架构 §8.1「≤10 章」）。 */
export const COARSE_CHAPTER_LIMIT = 10;
/** 召回查询字数上限：章纲为主＋近章摘要尾部，过长会让向量与词法两路同时漂。 */
export const REFERENCE_QUERY_MAX_CHARS = 400;
/** 粗召回结果少于该值时补一次全库检索。 */
export const COARSE_FALLBACK_MIN_HITS = 3;
// 有重排时的候选数（默认 50 → 重排 → top-12）由重排模型配置
// `capabilities.candidateLimit` 决定，见 `models/rerank-config.ts`。

export interface ReferencePassage {
  readonly id: string;
  readonly content: string;
  /** 段内取舍优先级：越大越先保留（组装器口径）。 */
  readonly priority: number;
  readonly chunkId: string;
  readonly refId: string;
  /**
   * RRF 融合分（**不是**余弦/词法原始分，两者量纲不同）。
   * 只在「多次检索合并」时有意义：同一份融合分才能判断哪条更该留下。
   */
  readonly score?: number;
}

export interface RefRecallOutcome {
  readonly passages: readonly ReferencePassage[];
  /** 检索自身是否降级（无查询向量 → 只走词法＋实体两路）。 */
  readonly degraded: boolean;
  readonly coarseChapters: number;
  readonly query: string;
  /** 命中的参考书 id（去重，用于 manifest 的来源标识）。 */
  readonly refIds: readonly string[];
  /** 降级留痕：`null` = 一切正常。 */
  readonly note: string | null;
  /** 本次是否真的跑过重排（false = 没配置重排器，或重排失败已回退）。 */
  readonly reranked: boolean;
  /** 送给重排的候选块数；0 = 本次没有重排。 */
  readonly rerankCandidates: number;
}

const EMPTY: RefRecallOutcome = {
  passages: [],
  degraded: false,
  coarseChapters: 0,
  query: '',
  refIds: [],
  note: null,
  reranked: false,
  rerankCandidates: 0,
};

/**
 * 章纲为主、近章摘要为辅拼召回查询（纯函数，可单测）。
 * 摘要按传入顺序追加，总长截到 `maxChars`。
 */
export function buildReferenceQuery(input: {
  readonly outline: string;
  readonly summaries?: readonly string[];
  readonly maxChars?: number;
}): string {
  const max = input.maxChars ?? REFERENCE_QUERY_MAX_CHARS;
  const outline = input.outline.trim();
  if (outline === '') return '';
  let query = outline;
  for (const summary of input.summaries ?? []) {
    if (query.length >= max) break;
    const text = summary.trim();
    if (text === '') continue;
    query = `${query}\n${text}`;
  }
  return query.slice(0, max);
}

/** 粗召回词项上限（再多就是拿粗召回当全文扫描）。 */
export const RECALL_TERMS_MAX = 8;

/**
 * 从章纲条目抽粗召回词项（标题 / 钩子 / 事件 / 出场人物）。
 * `events`/`characters` 在库里是 `unknown`（JSON 列），非字符串条目直接忽略。
 */
export function outlineRecallTerms(input: {
  readonly title?: string | null;
  readonly hook?: string | null;
  readonly events?: unknown;
  readonly characters?: unknown;
}): string[] {
  const terms: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (text !== '' && !terms.includes(text)) terms.push(text);
  };
  push(input.title ?? '');
  push(input.hook ?? '');
  if (Array.isArray(input.events)) {
    for (const event of input.events) push(event);
  } else {
    push(input.events);
  }
  if (Array.isArray(input.characters)) {
    for (const name of input.characters) push(name);
  } else {
    push(input.characters);
  }
  return terms.slice(0, RECALL_TERMS_MAX);
}

/** 按 `chunkId` 去重（保留先出现者），再按相关度分值降序。 */
export function mergeHits(base: readonly HybridHit[], extra: readonly HybridHit[]): HybridHit[] {
  const byChunk = new Map<string, HybridHit>();
  for (const hit of [...base, ...extra]) {
    if (!byChunk.has(hit.chunkId)) byChunk.set(hit.chunkId, hit);
  }
  return [...byChunk.values()].sort((a, b) => b.score - a.score);
}

/**
 * 用 cross-encoder 分数重排。
 *
 * 两个边界：
 * - 服务只回 `top_n` 条时，**没被打分的条目保留原顺序排在最后**（不能丢候选，
 *   否则「重排后反而少了几条」会让组装器以为库里的书变少）；
 * - 分数相同时用原下标稳定排序（`Array.prototype.sort` 在 V8 已稳定，但不依赖它）。
 */
export async function rerankHits(
  provider: RerankProvider,
  query: string,
  hits: readonly HybridHit[],
  topN: number,
): Promise<HybridHit[]> {
  if (hits.length <= 1) return [...hits];
  const candidates = await provider.rerank({
    query,
    documents: hits.map((hit) => hit.body),
    topN,
  });
  const scoreByIndex = new Map(candidates.map((candidate) => [candidate.index, candidate.score]));
  return hits
    .map((hit, index) => ({ hit, index, score: scoreByIndex.get(index) }))
    .sort((a, b) => {
      if (a.score === undefined && b.score === undefined) return a.index - b.index;
      if (a.score === undefined) return 1;
      if (b.score === undefined) return -1;
      if (b.score === a.score) return a.index - b.index;
      return b.score - a.score;
    })
    .map((item) => item.hit);
}

async function runHybrid(
  db: SqlDb,
  input: {
    readonly refIds: readonly string[];
    /** 仅实体路取本作品的圣经/档案实体名。 */
    readonly workId?: string;
    readonly query: string;
    readonly queryEmbedding: readonly number[] | null;
    readonly boostTerms: readonly string[];
    readonly k: number;
    /** 每路候选上限：必须 ≥ k，否则「召回 50」会被默认的 20 截断。 */
    readonly perRouteLimit?: number;
    readonly terms?: readonly string[];
    readonly chapterIds?: readonly string[];
  },
) {
  return hybridSearch(db, {
    refIds: input.refIds,
    ...(input.workId === undefined ? {} : { workId: input.workId }),
    query: input.query,
    ...(input.queryEmbedding === null ? {} : { queryEmbedding: input.queryEmbedding }),
    ...(input.boostTerms.length === 0 ? {} : { boostTerms: input.boostTerms }),
    ...(input.terms === undefined || input.terms.length === 0 ? {} : { terms: input.terms }),
    k: input.k,
    ...(input.perRouteLimit === undefined ? {} : { perRouteLimit: input.perRouteLimit }),
    ...(input.chapterIds === undefined ? {} : { chapterIds: input.chapterIds }),
  });
}

/**
 * 取本章的参考书片段候选。
 * `embedding = null` 时仍会跑（词法＋实体两路），只在返回值里标 `degraded`。
 */
export async function recallReferencePassages(
  deps: {
    readonly db: SqlDb;
    readonly embedding: EmbeddingProvider | null;
    /** 不给 = 不重排（保持 RRF 顺序，行为与改造前一致）。 */
    readonly rerank?: RerankProvider | null;
    /** 送给重排的候选数（12–100）；缺省 50，仅在 `rerank` 存在时生效。 */
    readonly rerankCandidateLimit?: number;
  },
  input: {
    /** 参与融合的书（共享素材池）；空数组 = 本章不注入参考书片段。 */
    readonly refIds: readonly string[];
    /** 仅实体路取本作品的实体名；不给 = 实体路跳过。 */
    readonly workId?: string;
    readonly query: string;
    readonly boostTerms?: readonly string[];
    readonly limit?: number;
    /** 粗召回词项（章纲标题/钩子/事件）；整段章纲永远不是摘要的子串，要靠词项。 */
    readonly terms?: readonly string[];
  },
): Promise<RefRecallOutcome> {
  const query = input.query.trim();
  if (query === '') return EMPTY;
  if (input.refIds.length === 0) return EMPTY;
  const limit = Math.min(Math.max(input.limit ?? REFERENCE_MAX_ITEMS, 1), REFERENCE_MAX_ITEMS);
  const rerank = deps.rerank ?? null;
  // 有重排就多召回一截候选；没有则与改造前完全一致（不多烧检索）
  const candidateLimit =
    rerank === null
      ? limit
      : Math.max(limit, normalizeRerankCandidateLimit(deps.rerankCandidateLimit));
  const boostTerms = input.boostTerms ?? [];

  const queryEmbedding =
    deps.embedding === null
      ? null
      : await embedQuery(deps.embedding, query).catch(() => null);
  const note = deps.embedding !== null && queryEmbedding === null ? '查询嵌入失败，本次走词法+实体' : null;

  const chapterIds = await coarseChapterSearch(deps.db, {
    refIds: input.refIds,
    query,
    limit: COARSE_CHAPTER_LIMIT,
    ...(input.terms === undefined ? {} : { terms: input.terms }),
  }).catch(() => [] as readonly string[]);

  const base = {
    refIds: input.refIds,
    ...(input.workId === undefined ? {} : { workId: input.workId }),
    query,
    queryEmbedding,
    boostTerms,
    k: candidateLimit,
    // 混合检索每路默认只取 20 条；有重排时把每路上限抬到候选数，
    // 否则「召回 50」实际最多 20 条，重排拿不到更靠后的候选。
    ...(rerank === null ? {} : { perRouteLimit: candidateLimit }),
    ...(input.terms === undefined ? {} : { terms: input.terms }),
  };
  const scoped =
    chapterIds.length === 0
      ? await runHybrid(deps.db, base).catch(() => null)
      : await runHybrid(deps.db, { ...base, chapterIds }).catch(() => null);

  if (scoped === null) {
    return { ...EMPTY, query, note: '参考书检索失败，本章不注入参考书片段' };
  }

  let hits = [...scoped.hits];
  if (chapterIds.length > 0 && hits.length < COARSE_FALLBACK_MIN_HITS) {
    const fallback = await runHybrid(deps.db, base).catch(() => null);
    if (fallback !== null) hits = mergeHits(scoped.hits, fallback.hits);
  }

  let reranked = false;
  let rerankNote: string | null = null;
  if (rerank !== null && hits.length > 1) {
    // 失败只降级：重排查不到、超时、返回脏数据都不许把异常抛进章节生成
    try {
      hits = await rerankHits(rerank, query, hits, limit);
      reranked = true;
    } catch (error) {
      rerankNote = `重排失败（${(error as Error).message}），已回退 RRF 顺序`;
    }
  }

  const passages: ReferencePassage[] = hits.slice(0, limit).map((hit, index) => ({
    id: `ref-${hit.chunkId}`,
    content: hit.body,
    priority: limit - index,
    chunkId: hit.chunkId,
    refId: hit.refId,
    score: hit.score,
  }));

  const notes = [note, rerankNote].filter((item): item is string => item !== null);

  return {
    passages,
    degraded: scoped.degraded,
    coarseChapters: chapterIds.length,
    query,
    refIds: [...new Set(passages.map((passage) => passage.refId))],
    note: notes.length === 0 ? null : notes.join('；'),
    reranked,
    rerankCandidates: rerank === null ? 0 : candidateLimit,
  };
}

/**
 * 章节生成用的装配入口：把「库 + 嵌入 + 章纲/摘要」收成一个调用，异常全部内聚。
 * `pool = null`（PG 不可用）直接返回空，不去碰检索。
 */
export async function recallReferencesForChapter(
  deps: {
    readonly pool: PgPool | null;
    readonly embedding: EmbeddingProvider | null;
    /** 重排器：不给 = 不重排（与改造前一致）。 */
    readonly rerank?: RerankProvider | null;
    /** 重排候选数（12–100）；缺省 50。 */
    readonly rerankCandidateLimit?: number;
    readonly warn?: (message: string) => void;
  },
  input: {
    /** 参与融合的书 id 列表（`work_refs.participate`）；空数组 = 本章不注入参考书片段。 */
    readonly refIds: readonly string[];
    /** 仅实体路取本作品的实体名。 */
    readonly workId?: string;
    readonly outline: string;
    readonly summaries?: readonly string[];
    readonly boostTerms?: readonly string[];
    readonly terms?: readonly string[];
  },
): Promise<RefRecallOutcome> {
  if (deps.pool === null) return EMPTY;
  const query = buildReferenceQuery({
    outline: input.outline,
    ...(input.summaries === undefined ? {} : { summaries: input.summaries }),
  });
  if (query === '') return EMPTY;
  try {
    return await recallReferencePassages(
      {
        db: asSqlDb(deps.pool),
        embedding: deps.embedding,
        rerank: deps.rerank ?? null,
        ...(deps.rerankCandidateLimit === undefined
          ? {}
          : { rerankCandidateLimit: deps.rerankCandidateLimit }),
      },
      {
        refIds: input.refIds,
        ...(input.workId === undefined ? {} : { workId: input.workId }),
        query,
        ...(input.boostTerms === undefined ? {} : { boostTerms: input.boostTerms }),
        ...(input.terms === undefined ? {} : { terms: input.terms }),
      },
    );
  } catch (error) {
    deps.warn?.(`参考书召回异常（已降级，不影响生成）：${(error as Error).message}`);
    return { ...EMPTY, query, note: '参考书召回异常，本章不注入参考书片段' };
  }
}
