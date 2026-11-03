/**
 * 自有作品章节版本的批量嵌入（PRD 7.3-B「召回片段」的前置生产者）。
 *
 * `chunk_vec` 早就为这件事留了位子（`scope IN ('work','ref')`、注释写明
 * `chunk_id` 多态可指向 `chapter_versions.id`），但全仓没有写入方，
 * 所以生成期的 `recall` 段位此前恒空。
 *
 * 三条口径：
 * 1. **一章只保留当前版本的向量**：`scope='work'`、`scope_id = chapter_id`、
 *    `chunk_id = 当前版本 id`，并在每次运行后清掉不属于当前版本的行；
 *    否则回退/废弃稿会被当成前文召回给模型。
 * 2. **只补缺口，不重算全库**：反连 `chunk_vec` 主键取「还没有向量的当前版本」，
 *    默认按章号倒序（近章更可能被引用），并允许限界——生成路径每次只补一小批，
 *    全量回填交给 `ops/embed-versions.ts`。
 * 3. **失败不静默**：维度/条数不符立即抛错，已完成批次保留（可重入）。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import { deleteStaleWorkVectors, upsertChunkVectors, type ChunkVectorRow } from '../vector/chunk-vec';
import { assertVectorDim } from '../vector/dim';
import { EmbeddingError } from './errors';
import type { EmbeddingProvider } from './types';

/** 生成路径每次最多补的版本数：再多会把章节生成的尾部时拖长。 */
export const EMBED_VERSIONS_PER_RUN = 96;
/** 单条正文嵌入的字数上限：整章正文足够长，截窗口保住请求体积与延迟。 */
export const EMBED_VERSIONS_MAX_CHARS = 4000;

export interface EmbedVersionsOptions {
  readonly workId: string;
  readonly provider: EmbeddingProvider;
  /** model_configs.id（哈希嵌入为 null）。 */
  readonly modelId?: string | null;
  /** 本次最多处理多少个版本；缺省 `EMBED_VERSIONS_PER_RUN`，回填脚本可传 Infinity 语义的大数。 */
  readonly limit?: number;
  /** 每次 API 请求的条数。 */
  readonly batchSize?: number;
  /** 同时在飞的批次数。 */
  readonly concurrency?: number;
  readonly onProgress?: (done: number, total: number) => void;
}

export interface EmbedVersionsResult {
  readonly workId: string;
  readonly scanned: number;
  readonly embedded: number;
  readonly batches: number;
  readonly tokensIn: number;
  readonly staleDeleted: number;
  readonly dim: number;
  readonly durationMs: number;
}

interface MissingRow extends Record<string, unknown> {
  chapter_id: string;
  version_id: string;
  body: string;
}

/** 取「当前版本还没有向量」的章节，按章号倒序。 */
export async function listVersionsMissingVectors(
  db: SqlDb,
  options: { readonly workId: string; readonly limit: number },
): Promise<readonly { chapterId: string; versionId: string; body: string }[]> {
  const result = await db.query<MissingRow>(
    `SELECT c.id AS chapter_id, cv.id AS version_id, cv.body
       FROM chapters c
       JOIN chapter_versions cv ON cv.id = c.current_version_id
      WHERE c.work_id = $1::uuid
        AND NOT EXISTS (SELECT 1 FROM chunk_vec w WHERE w.chunk_id = cv.id)
        AND length(btrim(cv.body)) > 0
      ORDER BY c.chapter_no DESC
      LIMIT $2`,
    [options.workId, options.limit],
  );
  return result.rows.map((row) => ({ chapterId: row.chapter_id, versionId: row.version_id, body: row.body }));
}

export async function embedCurrentVersions(
  db: SqlDb,
  options: EmbedVersionsOptions,
): Promise<EmbedVersionsResult> {
  const startedAt = Date.now();
  const limit = options.limit ?? EMBED_VERSIONS_PER_RUN;
  const batchSize = options.batchSize ?? 16;
  const concurrency = options.concurrency ?? 2;

  // 与参考书侧同一道闸门：列类型 / schema_meta / provider 三者一致才写
  const dimInfo = await assertVectorDim(db, options.provider.dim);
  const dim = dimInfo.column;

  const missing = await listVersionsMissingVectors(db, { workId: options.workId, limit });
  const batches: MissingRow[][] = [];
  for (let i = 0; i < missing.length; i += batchSize) {
    batches.push(
      missing.slice(i, i + batchSize).map((row) => ({
        chapter_id: row.chapterId,
        version_id: row.versionId,
        body: row.body,
      })),
    );
  }

  let embedded = 0;
  let tokensIn = 0;
  let nextBatch = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextBatch;
      nextBatch += 1;
      const batch = batches[index];
      if (batch === undefined) return;

      const texts = batch.map((row) => row.body.slice(0, EMBED_VERSIONS_MAX_CHARS));
      const result = await options.provider.embed(texts);
      if (result.vectors.length !== batch.length) {
        throw new EmbeddingError(
          'E_EMBEDDING_DIM',
          `章节嵌入条数不符：请求 ${String(batch.length)} 条，返回 ${String(result.vectors.length)} 条`,
          { requested: batch.length, returned: result.vectors.length },
        );
      }
      for (const vector of result.vectors) {
        if (vector.length !== options.provider.dim) {
          throw new EmbeddingError(
            'E_EMBEDDING_DIM',
            `章节嵌入维度不符：配置 ${String(options.provider.dim)}，返回 ${String(vector.length)}`,
            { expected: options.provider.dim, actual: vector.length },
          );
        }
      }

      const rows: ChunkVectorRow[] = batch.map((row, position) => ({
        chunkId: row.version_id,
        refId: row.chapter_id,
        workId: options.workId,
        embedding: result.vectors[position] ?? [],
        modelId: options.modelId ?? options.provider.modelId ?? null,
        scope: 'work' as const,
        scopeId: row.chapter_id,
      }));
      await upsertChunkVectors(db, dim, rows);

      embedded += batch.length;
      tokensIn += result.tokensIn;
      options.onProgress?.(embedded, missing.length);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, batches.length)) }, () => worker()),
  );

  const staleDeleted = await deleteStaleWorkVectors(db, options.workId);

  return {
    workId: options.workId,
    scanned: missing.length,
    embedded,
    batches: batches.length,
    tokensIn,
    staleDeleted,
    dim,
    durationMs: Date.now() - startedAt,
  };
}
