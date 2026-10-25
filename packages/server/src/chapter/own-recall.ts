/**
 * 自有作品「召回片段」段的装配入口（PRD 7.3-B 可选段 / 架构 §8.1 的作品侧）。
 *
 * 与 `ref-recall.ts` 同一条铁律：**任何一步失败只让该段变空，绝不让章节生成失败**。
 * 段位此前恒空的原因是「没有写入方」——`chunk_vec.scope='work'` 一直没人填，
 * 所以这里在建检索之前先补一次有界的嵌入（缺口才嵌，不重算全库）。
 *
 * 上限 `RECALL_MAX_ITEMS` 必须等于 `BUDGET_SPECS.recall.maxCount`，
 * 否则多取的条目会被组装器按 max-count 裁掉，白烧一次检索。
 */
'use strict';

import {
  EMBED_VERSIONS_PER_RUN,
  asSqlDb,
  embedCurrentVersions,
  embedQuery,
  workRecallSearch,
  type EmbeddingProvider,
  type WorkRecallHit,
} from '@novel/ai-engine';
import type { PgPool } from '@novel/storage';

import { buildReferenceQuery } from './ref-recall';

/** 与 `context/budget.ts` 的 `BUDGET_SPECS.recall.maxCount` 同口径。 */
export const RECALL_MAX_ITEMS = 8;

export interface OwnRecallItem {
  readonly id: string;
  readonly content: string;
  readonly priority: number;
}

export interface OwnRecallOutcome {
  readonly items: readonly OwnRecallItem[];
  readonly degraded: boolean;
  /** 命中的版本 id（写进 manifest 的来源标识）。 */
  readonly versionIds: readonly string[];
  readonly note: string | null;
  /** 本次补嵌前文消耗的输入 token（调用方写 usage_ledger，role=embedding）。 */
  readonly embedTokensIn: number;
}

const EMPTY: OwnRecallOutcome = {
  items: [],
  degraded: false,
  versionIds: [],
  note: null,
  embedTokensIn: 0,
};

/**
 * 章尾片段前缀上「第 N 章」，让模型知道这是前文而不是本章内容。
 * 来源标注走正文本身，不依赖 meta（`meta` 不进消息体）。
 */
function toContent(hit: WorkRecallHit): string {
  return `第 ${String(hit.chapterNo)} 章（已写正文·章尾）：${hit.body}`;
}

export async function recallOwnPassages(
  deps: {
    readonly pool: PgPool | null;
    readonly embedding: EmbeddingProvider | null;
    readonly warn?: (message: string) => void;
  },
  input: {
    readonly workId: string;
    readonly outline: string;
    readonly summaries?: readonly string[];
    readonly terms?: readonly string[];
    readonly boostTerms?: readonly string[];
    readonly excludeChapterIds?: readonly string[];
  },
): Promise<OwnRecallOutcome> {
  if (deps.pool === null) return EMPTY;
  const query = buildReferenceQuery({
    outline: input.outline,
    ...(input.summaries === undefined ? {} : { summaries: input.summaries }),
  });
  if (query === '') return EMPTY;
  const db = asSqlDb(deps.pool);

  let embedNote: string | null = null;
  let embedTokensIn = 0;
  if (deps.embedding !== null) {
    try {
      // 只补缺口：刚写完的章节在这里进向量库，下一次生成就召得回
      const embedded = await embedCurrentVersions(db, {
        workId: input.workId,
        provider: deps.embedding,
        limit: EMBED_VERSIONS_PER_RUN,
      });
      embedTokensIn = embedded.tokensIn;
    } catch (error) {
      embedNote = `本章前文向量补齐失败：${(error as Error).message}`;
      deps.warn?.(embedNote);
    }
  }

  try {
    const queryEmbedding = deps.embedding === null ? null : await embedQuery(deps.embedding, query);
    const result = await workRecallSearch(db, {
      workId: input.workId,
      query,
      ...(input.terms === undefined ? {} : { terms: input.terms }),
      ...(queryEmbedding === null ? {} : { queryEmbedding }),
      ...(input.boostTerms === undefined ? {} : { boostTerms: input.boostTerms }),
      ...(input.excludeChapterIds === undefined ? {} : { excludeChapterIds: input.excludeChapterIds }),
      k: RECALL_MAX_ITEMS,
    });

    return {
      items: result.hits.map((hit, index) => ({
        id: `recall-${hit.versionId}`,
        content: toContent(hit),
        priority: RECALL_MAX_ITEMS - index,
      })),
      degraded: result.degraded,
      versionIds: result.hits.map((hit) => hit.versionId),
      note: embedNote ?? (result.degraded ? '无查询向量，前文召回走词法+实体' : null),
      embedTokensIn,
    };
  } catch (error) {
    const note = `前文召回失败（已降级，不影响生成）：${(error as Error).message}`;
    deps.warn?.(note);
    return { ...EMPTY, note, embedTokensIn };
  }
}
