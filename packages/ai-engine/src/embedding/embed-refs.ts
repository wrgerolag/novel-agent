/**
 * 参考书分块批量嵌入 + 落 `chunk_vec`（ADR-05 / 时序图「批量嵌入 并发4 批32」）。
 *
 * 纪律：
 * 1. **先校验维度再嵌入落库**（meta / 列类型 / provider 三向一致）；
 * 2. **upsert 保 uuid**：重跑时 `chunk_id` 不变，向量不会与正文脱钩；
 * 3. **清理陈旧向量**：章节数变少后，`chunk_vec` 里不能留下指向已删 chunk 的孤儿；
 * 4. 失败不静默：任何一批维度/条数不符立即抛错，已完成批次保留（可重入重跑）。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import {
  deleteStaleRefVectors,
  upsertChunkVectors,
  type ChunkVectorRow,
} from '../vector/chunk-vec';
import { assertVectorDim } from '../vector/dim';
import { EmbeddingError } from './errors';
import type { EmbeddingProvider } from './types';

export interface EmbedRefsOptions {
  readonly refId: string;
  readonly provider: EmbeddingProvider;
  /** model_configs.id（哈希嵌入为 null）。 */
  readonly modelId?: string | null;
  /** 每次 API 请求的条数（默认 32）。 */
  readonly batchSize?: number;
  /** 同时在飞的批次数（默认 4）。 */
  readonly concurrency?: number;
  readonly onProgress?: (done: number, total: number) => void;
}

export interface EmbedRefsResult {
  readonly refId: string;
  readonly dim: number;
  readonly chunkCount: number;
  readonly embedded: number;
  readonly batches: number;
  readonly tokensIn: number;
  readonly durationMs: number;
  readonly embedMs: number;
  readonly writeMs: number;
  readonly staleDeleted: number;
}

interface RefRow extends Record<string, unknown> {
  id: string;
  work_id: string | null;
}
interface ChunkRow extends Record<string, unknown> {
  id: string;
  body: string;
}

export async function embedRefChunks(
  db: SqlDb,
  options: EmbedRefsOptions,
): Promise<EmbedRefsResult> {
  const startedAt = Date.now();
  const batchSize = options.batchSize ?? 32;
  const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 4));
  if (batchSize < 1) throw new Error(`batchSize 非法：${String(batchSize)}`);

  const refResult = await db.query<RefRow>(
    'SELECT id FROM refs WHERE id = $1::uuid',
    [options.refId],
  );
  const ref = refResult.rows[0];
  if (ref === undefined) throw new Error(`参考书不存在：${options.refId}`);
  const refId = ref.id;

  await assertVectorDim(db, options.provider.dim);

  const chunksResult = await db.query<ChunkRow>(
    'SELECT id, body FROM ref_chunks WHERE ref_id = $1::uuid ORDER BY idx',
    [options.refId],
  );
  const chunks = chunksResult.rows;
  if (chunks.length === 0) {
    return {
      refId,
      dim: options.provider.dim,
      chunkCount: 0,
      embedded: 0,
      batches: 0,
      tokensIn: 0,
      durationMs: Date.now() - startedAt,
      embedMs: 0,
      writeMs: 0,
      staleDeleted: 0,
    };
  }

  const batches: ChunkRow[][] = [];
  for (let i = 0; i < chunks.length; i += batchSize) {
    batches.push(chunks.slice(i, i + batchSize));
  }

  let embedded = 0;
  let tokensIn = 0;
  let embedMs = 0;
  let writeMs = 0;
  let nextBatch = 0;

  async function worker(): Promise<void> {
    while (true) {
      const batchIndex = nextBatch;
      nextBatch += 1;
      const batch = batches[batchIndex];
      if (batch === undefined) return;

      const embedStart = Date.now();
      const result = await options.provider.embed(batch.map((chunk) => chunk.body));
      embedMs += Date.now() - embedStart;

      if (result.vectors.length !== batch.length) {
        throw new EmbeddingError(
          'E_EMBEDDING_DIM',
          `嵌入条数不符：请求 ${String(batch.length)} 条，返回 ${String(result.vectors.length)} 条`,
          { requested: batch.length, returned: result.vectors.length },
        );
      }
      for (const vector of result.vectors) {
        if (vector.length !== options.provider.dim) {
          throw new EmbeddingError(
            'E_EMBEDDING_DIM',
            `嵌入维度不符：配置 ${String(options.provider.dim)}，返回 ${String(vector.length)}`,
            { expected: options.provider.dim, actual: vector.length },
          );
        }
      }

      const rows: ChunkVectorRow[] = batch.map((chunk, index) => ({
        chunkId: chunk.id,
        refId,
        // 共享素材池：参考书向量不归属任何作品（chunk_vec.work_id = NULL）
        workId: null,
        embedding: result.vectors[index] ?? [],
        modelId: options.modelId ?? options.provider.modelId ?? null,
      }));

      const writeStart = Date.now();
      await upsertChunkVectors(db, options.provider.dim, rows);
      writeMs += Date.now() - writeStart;

      embedded += batch.length;
      tokensIn += result.tokensIn;
      options.onProgress?.(embedded, chunks.length);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()),
  );

  const staleDeleted = await deleteStaleRefVectors(db, refId);

  return {
    refId,
    dim: options.provider.dim,
    chunkCount: chunks.length,
    embedded,
    batches: batches.length,
    tokensIn,
    durationMs: Date.now() - startedAt,
    embedMs,
    writeMs,
    staleDeleted,
  };
}

/** 单条查询嵌入（检索入口用；批次语义与落库一致）。 */
export async function embedQuery(
  provider: EmbeddingProvider,
  query: string,
): Promise<readonly number[]> {
  const result = await provider.embed([query]);
  const vector = result.vectors[0];
  if (vector === undefined || vector.length !== provider.dim) {
    throw new EmbeddingError('E_EMBEDDING_DIM', `查询嵌入维度非法：${String(vector?.length ?? 0)}`, {
      expected: provider.dim,
      actual: vector?.length ?? 0,
    });
  }
  return vector;
}
