/**
 * 生成期「按需检索」装配（作家视角 v2 · A+B 的 B 层）。
 *
 * 分工：
 * - `ai-engine/chapter/retrieval-plan.ts` 只负责「问模型要几条检索意图」；
 * - 本模块负责把意图落到**现成的** `recallReferencePassages`（三路混合 + RRF + 重排），
 *   再与既有的确定性召回结果合并。检索算法一行没改。
 *
 * 三条口径（都是踩过坑后的取舍）：
 * 1. **确定性召回一条不丢**：章纲词项那条路是「总能跑、不会更差」的基线，
 *    意图召回只能往里加材料，不能把它挤掉。所以合并时给基线 1.10 的先验
 *    （它已经过一次重排校验），只让明显更强的意图命中把弱基线顶下去；
 * 2. **意图召回不重排**：本机 CPU 上重排一次要 ~20s（50 候选），4 条意图各重排一次
 *    等于把单章时延翻倍。基线的重排结果已经够用，意图命中按 RRF 分参与比较即可；
 * 3. **任何一步失败只降级**：没有规划模型、规划超时、模型给了坏 JSON、单条意图检索抛错，
 *    都退回「只有基线召回」的结果，并在 `planNote` 里留下证据。
 */
'use strict';

import {
  asSqlDb,
  matchCatalogBook,
  planReferenceRetrieval,
  type ChatGateway,
  type EmbeddingProvider,
  type RerankProvider,
  type RetrievalCatalogBook,
  type RetrievalIntent,
} from '@novel/ai-engine';
import type { AuthoringStore, PgPool } from '@novel/storage';

import {
  recallReferencePassages,
  recallReferencesForChapter,
  REFERENCE_MAX_ITEMS,
  type ReferencePassage,
  type RefRecallOutcome,
} from './ref-recall';

/** 为基线召回保留的先验系数（1.10 = 「同等分数时基线优先」，不是硬性压制）。 */
export const BASELINE_PRIOR = 1.1;
/** 单条意图最多取几条候选。 */
export const PLAN_HITS_PER_INTENT = 4;
/** 送给规划器的章节标题上限（每本书）。 */
export const CATALOG_CHAPTERS_PER_BOOK = 200;

export interface PlannedQuery {
  /** 实际执行的检索串。 */
  readonly query: string;
  /** 模型点名的书名（`null` = 全部参与的书）。 */
  readonly book: string | null;
  /** 本次实际检索的书的 id（书名没对上时就是全部）。 */
  readonly refIds: readonly string[];
  readonly hits: number;
}

export interface PlannedRecallOutcome extends RefRecallOutcome {
  readonly plan: readonly PlannedQuery[];
  /** `off` = 开关没开（不花这次调用）；`empty` = 模型认为本章不需要额外参照。 */
  readonly planStatus: 'off' | 'completed' | 'empty' | 'skipped';
  readonly planNote: string | null;
  readonly planModel: string | null;
  readonly planUsage: { readonly tokensIn: number; readonly tokensOut: number };
  /** 本次规划多召回了多少条（合并后被真正采纳的增量）。 */
  readonly planAdded: number;
}

/**
 * 读参考书目录（书名 + 正文章标题），作为规划器的唯一事实来源。
 * 单本书读失败只影响它自己：目录少一本不会让本章失去参考书片段。
 *
 * `titles` 由调用方从 `listRefs` 建好传进来——同一份书名映射还要给上下文清单当标签，
 * 在这里再查一次只会多打一次库。
 */
export async function loadReferenceCatalog(
  store: Pick<AuthoringStore, 'listRefChapters'>,
  input: { readonly refIds: readonly string[]; readonly titles: ReadonlyMap<string, string> },
): Promise<RetrievalCatalogBook[]> {
  if (input.refIds.length === 0) return [];
  const books: RetrievalCatalogBook[] = [];
  for (const refId of input.refIds) {
    const page = await store
      .listRefChapters(refId, { limit: CATALOG_CHAPTERS_PER_BOOK })
      .catch(() => null);
    const chapterTitles = (page?.items ?? [])
      .filter((item) => item.role === 'content' && item.title !== null && item.title.trim() !== '')
      .map((item) => item.title as string);
    books.push({ refId, title: input.titles.get(refId) ?? refId.slice(0, 8), chapterTitles });
  }
  return books;
}

/**
 * 合并「基线召回」与「意图召回」。
 *
 * 去重按 `chunkId`（同一块被两个查询命中只留一条，取更高的分）；
 * 排序按 `score × (基线 ? BASELINE_PRIOR : 1)`，**没有分数**的条目排在最后并保持原序
 * （旧数据/降级路径可能没有 `score`，不能因此把它当 0 分丢掉）。
 */
export function mergePlannedPassages(
  baseline: readonly ReferencePassage[],
  planned: readonly (readonly ReferencePassage[])[],
  limit = REFERENCE_MAX_ITEMS,
): ReferencePassage[] {
  const byChunk = new Map<string, { passage: ReferencePassage; rank: number }>();
  const admit = (passage: ReferencePassage, isBaseline: boolean): void => {
    const existing = byChunk.get(passage.chunkId);
    const score = passage.score;
    if (existing === undefined) {
      byChunk.set(passage.chunkId, { passage, rank: isBaseline ? BASELINE_PRIOR : 1 });
      return;
    }
    // 同块重复命中：保留分高者，但先验取「是否曾出现在基线里」的较大值
    const existingScore = existing.passage.score ?? -1;
    const nextScore = score ?? -1;
    if (nextScore > existingScore) existing.passage = passage;
    if (isBaseline) existing.rank = BASELINE_PRIOR;
  };
  for (const passage of baseline) admit(passage, true);
  for (const group of planned) {
    for (const passage of group) admit(passage, false);
  }
  const ordered = [...byChunk.values()]
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const scoreA = a.entry.passage.score;
      const scoreB = b.entry.passage.score;
      if (scoreA === undefined && scoreB === undefined) return a.index - b.index;
      if (scoreA === undefined) return 1;
      if (scoreB === undefined) return -1;
      const weighted = scoreB * b.entry.rank - scoreA * a.entry.rank;
      return weighted !== 0 ? weighted : a.index - b.index;
    })
    .slice(0, limit)
    .map((item) => item.entry.passage);
  // priority 是组装器的段内取舍依据：必须按合并后的顺序重排，否则裁剪会先砍掉前几条
  return ordered.map((passage, index) => ({ ...passage, priority: ordered.length - index }));
}

export interface PlannedRecallInput {
  readonly refIds: readonly string[];
  readonly workId?: string;
  readonly outline: string;
  readonly summaries?: readonly string[];
  readonly boostTerms?: readonly string[];
  readonly terms?: readonly string[];
  /** 目录（`loadReferenceCatalog` 的结果）；空数组 = 规划退化为「全部参与的书」。 */
  readonly catalog: readonly RetrievalCatalogBook[];
  /** 开关：`false` = 不花这次调用，行为与改造前完全一致。 */
  readonly enabled: boolean;
}

export async function recallReferencesWithPlan(
  deps: {
    readonly pool: PgPool | null;
    readonly embedding: EmbeddingProvider | null;
    readonly rerank?: RerankProvider | null;
    readonly rerankCandidateLimit?: number;
    /** 取规划网关；`null` = 没配可用模型（降级，不报错）。 */
    readonly plannerGateway: () => Promise<ChatGateway | null>;
    readonly warn?: (message: string) => void;
  },
  input: PlannedRecallInput,
): Promise<PlannedRecallOutcome> {
  const baseline = await recallReferencesForChapter(
    {
      pool: deps.pool,
      embedding: deps.embedding,
      rerank: deps.rerank ?? null,
      ...(deps.rerankCandidateLimit === undefined
        ? {}
        : { rerankCandidateLimit: deps.rerankCandidateLimit }),
      ...(deps.warn === undefined ? {} : { warn: deps.warn }),
    },
    {
      refIds: input.refIds,
      ...(input.workId === undefined ? {} : { workId: input.workId }),
      outline: input.outline,
      ...(input.summaries === undefined ? {} : { summaries: input.summaries }),
      ...(input.boostTerms === undefined ? {} : { boostTerms: input.boostTerms }),
      ...(input.terms === undefined ? {} : { terms: input.terms }),
    },
  );

  const plain: PlannedRecallOutcome = {
    ...baseline,
    plan: [],
    planStatus: input.enabled ? 'skipped' : 'off',
    planNote: null,
    planModel: null,
    planUsage: { tokensIn: 0, tokensOut: 0 },
    planAdded: 0,
  };
  if (!input.enabled) return plain;
  if (deps.pool === null || input.refIds.length === 0) {
    return { ...plain, planStatus: 'skipped', planNote: '没有参与的书或数据库不可用，跳过检索规划' };
  }

  const gateway = await deps.plannerGateway().catch(() => null);
  if (gateway === null) {
    return { ...plain, planStatus: 'skipped', planNote: '未配置可用于检索规划的对话模型' };
  }

  const plan = await planReferenceRetrieval({
    gateway,
    outline: input.outline,
    books: input.catalog,
  });
  const usage = { tokensIn: plan.usage.tokensIn, tokensOut: plan.usage.tokensOut };
  if (plan.status === 'skipped') {
    deps.warn?.(`检索规划降级（${plan.errorCode ?? 'unknown'}）：${plan.detail ?? ''}`);
    return {
      ...plain,
      planStatus: 'skipped',
      planNote: `检索规划未完成（${plan.errorCode ?? 'unknown'}），本章用章纲词项检索`,
      planModel: gateway.model,
      planUsage: usage,
    };
  }
  if (plan.intents.length === 0) {
    return {
      ...plain,
      planStatus: 'empty',
      planNote: plan.detail ?? '模型认为本章不需要额外参照',
      planModel: gateway.model,
      planUsage: usage,
    };
  }

  const groups: ReferencePassage[][] = [];
  const executed: PlannedQuery[] = [];
  for (const intent of plan.intents) {
    const scoped = scopeIntent(intent, input.refIds, input.catalog);
    const outcome = await recallIntentPassages(deps, input, scoped.refIds, intent).catch(() => null);
    groups.push(outcome === null ? [] : [...outcome]);
    executed.push({
      query: intent.query,
      book: scoped.book,
      refIds: scoped.refIds,
      hits: outcome?.length ?? 0,
    });
  }

  const merged = mergePlannedPassages(baseline.passages, groups);
  const baselineChunks = new Set(baseline.passages.map((passage) => passage.chunkId));
  const planAdded = merged.filter((passage) => !baselineChunks.has(passage.chunkId)).length;
  const notes = [baseline.note].filter((item): item is string => item !== null);
  if (executed.every((item) => item.hits === 0)) {
    notes.push('检索规划给出的意图在本章没有命中任何参考书片段');
  }

  return {
    ...baseline,
    passages: merged,
    refIds: [...new Set(merged.map((passage) => passage.refId))],
    note: notes.length === 0 ? null : notes.join('；'),
    plan: executed,
    planStatus: 'completed',
    planNote: null,
    planModel: gateway.model,
    planUsage: usage,
    planAdded,
  };
}

/** 意图的书名 → 检索范围；对不上就退回全部参与的书（不猜）。 */
export function scopeIntent(
  intent: RetrievalIntent,
  allRefIds: readonly string[],
  catalog: readonly RetrievalCatalogBook[],
): { readonly refIds: readonly string[]; readonly book: string | null } {
  const matched = matchCatalogBook(catalog, intent.book);
  if (matched === null) return { refIds: allRefIds, book: intent.book };
  return { refIds: [matched.refId], book: matched.title };
}

async function recallIntentPassages(
  deps: {
    readonly pool: PgPool | null;
    readonly embedding: EmbeddingProvider | null;
  },
  input: PlannedRecallInput,
  refIds: readonly string[],
  intent: RetrievalIntent,
): Promise<readonly ReferencePassage[]> {
  if (deps.pool === null) return [];
  const outcome = await recallReferencePassages(
    // 意图召回**不重排**：重排一次 ~20s（CPU），4 条意图等于把单章时延翻倍
    { db: asSqlDb(deps.pool), embedding: deps.embedding, rerank: null },
    {
      refIds,
      ...(input.workId === undefined ? {} : { workId: input.workId }),
      query: intent.query,
      ...(intent.terms.length === 0 ? {} : { terms: intent.terms }),
      ...(input.boostTerms === undefined ? {} : { boostTerms: input.boostTerms }),
      limit: PLAN_HITS_PER_INTENT,
    },
  );
  return outcome.passages;
}
