/**
 * 向量维度三向校验（ADR-05「维度可配置」的落地守卫）。
 *
 * 维度是列类型的一部分（`halfvec(2560)`）；`schema_meta.vector_dim` 是启动口径。
 * 两者与嵌入提供者的输出维度必须一致——不一致时**明确报错**，
 * 不允许「先写进去再让查询报 operator does not exist」。
 *
 * 为什么是 `halfvec` 而不是 `vector`：pgvector 的 HNSW 索引上限为
 * `vector` 2000 维 / `halfvec` 4000 维（8KB page），2560 维只有 halfvec 能建索引。
 */
'use strict';

import type { SqlDb } from '../sql/db';
import { RetrievalError } from './errors';

/** 库内向量列维度（与 `0023_embedding_halfvec_2560.sql` 同口径）。 */
export const VECTOR_COLUMN_DIM = 2560;
/**
 * SQL 侧显式转换类型。
 *
 * 每条 `<=>` 与 INSERT 都必须写这个 cast，且要与列类型逐字一致——opclass 只认
 * `halfvec_cosine_ops`，写成 `::vector` 会退化成 Seq Scan 且**不报错**。
 */
export const VECTOR_SQL_TYPE = `halfvec(${String(VECTOR_COLUMN_DIM)})`;

export interface VectorDimInfo {
  readonly meta: number;
  readonly column: number;
  readonly columnType: string;
}

interface MetaRow extends Record<string, unknown> {
  value: string;
}
interface ColumnRow extends Record<string, unknown> {
  type: string;
}

function parseVectorDim(columnType: string): number {
  const match = /^(?:halfvec|vector)\((\d+)\)/u.exec(columnType);
  if (match === null) {
    throw new RetrievalError(
      'E_VECTOR_DIM_MISMATCH',
      `chunk_vec.embedding 不是定长 vector(n)/halfvec(n)：${columnType}`,
      { columnType },
    );
  }
  return Number.parseInt(match[1] ?? '', 10);
}

/** 读取库内声明的维度（meta 与列类型分别读，便于报错时指出是哪一侧）。 */
export async function readVectorDim(db: SqlDb): Promise<VectorDimInfo> {
  const metaResult = await db.query<MetaRow>("SELECT value FROM schema_meta WHERE key = 'vector_dim'");
  const metaRaw = metaResult.rows[0]?.value;
  if (metaRaw === undefined) {
    throw new RetrievalError('E_VECTOR_DIM_MISMATCH', 'schema_meta.vector_dim 缺失（库未迁移或迁移不完整）');
  }
  const meta = Number.parseInt(metaRaw, 10);
  if (!Number.isInteger(meta) || meta <= 0) {
    throw new RetrievalError('E_VECTOR_DIM_MISMATCH', `schema_meta.vector_dim 非法：${metaRaw}`, {
      metaRaw,
    });
  }

  const columnResult = await db.query<ColumnRow>(
    `SELECT format_type(atttypid, atttypmod) AS type
       FROM pg_attribute
      WHERE attrelid = to_regclass('chunk_vec') AND attname = 'embedding' AND NOT attisdropped`,
  );
  const columnType = columnResult.rows[0]?.type;
  if (columnType === undefined) {
    throw new RetrievalError('E_VECTOR_DIM_MISMATCH', 'chunk_vec.embedding 列不存在（库未迁移）');
  }
  const column = parseVectorDim(columnType);
  return { meta, column, columnType };
}

/** 嵌入提供者输出维度必须与 meta + 列类型一致。 */
export async function assertVectorDim(db: SqlDb, actual: number): Promise<VectorDimInfo> {
  const info = await readVectorDim(db);
  if (!Number.isInteger(actual) || actual <= 0) {
    throw new RetrievalError('E_VECTOR_DIM_MISMATCH', `嵌入提供者维度非法：${String(actual)}`, {
      actual,
      ...info,
    });
  }
  if (info.meta !== actual || info.column !== actual) {
    throw new RetrievalError(
      'E_VECTOR_DIM_MISMATCH',
      `向量维度不一致：嵌入提供者 ${String(actual)}，schema_meta ${String(info.meta)}，列类型 ${String(info.column)}（${info.columnType}）`,
      { actual, meta: info.meta, column: info.column, columnType: info.columnType },
    );
  }
  return info;
}
