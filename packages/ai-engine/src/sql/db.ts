/**
 * 检索层的最小 SQL 面（ADR-21 的缝）。
 *
 * ai-engine 不接触 `pg`：池与连接用 `@novel/storage` 的 `PgPool` 类型 + 工厂适配，
 * 这样 `E_RETRIEVAL_*` 的错误与 SQL 都能单测，而驱动依赖仍只存在于 storage/drivers。
 *
 * 为什么需要 `connect()`：检索的 GUC（`hnsw.ef_search` / `hnsw.iterative_scan`）
 * 必须是**连接级 SET + SHOW 自证**（ADR-05 v1.4 / C5）。`pool.query` 可能落在不同连接上，
 * 拿不到「同一个会话」就无法证明参数真的生效。
 */
'use strict';

import { createPoolExecutor, type Executor, type PgPool } from '@novel/storage';

export interface SqlSession extends Executor {
  release(): void;
}

export interface SqlDb extends Executor {
  connect(): Promise<SqlSession>;
}

/** 把 storage 的连接池包成检索层可用的「池 + 会话」形状。 */
export function asSqlDb(pool: PgPool): SqlDb {
  const executor = createPoolExecutor(pool);

  return {
    query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      return executor.query<R>(sql, params);
    },

    async connect(): Promise<SqlSession> {
      const client = await pool.connect();
      return {
        async query<R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) {
          const result = await client.query(sql, params === undefined ? undefined : [...params]);
          return { rows: result.rows as R[], rowCount: result.rowCount };
        },
        release() {
          client.release();
        },
      };
    },
  };
}
