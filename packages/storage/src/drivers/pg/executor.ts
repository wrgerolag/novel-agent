/**
 * SQL 执行器适配（把 pool / client 收敛成仓储需要的 `Executor`）。
 *
 * 只在这一层接触 `pg` 的返回形状（`rows` / `rowCount` / bigint 字符串），
 * 仓储实现与业务层看到的是 `QueryResult<R>`。
 */
'use strict';

import type { Pool, PoolClient } from 'pg';
import type { Executor } from '../../repository/ports';

/** 池或事务 client 都可包成执行器（同签名 = 仓储可移植）。 */
export function createExecutor(source: Pool | PoolClient): Executor {
  return {
    async query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const result = await source.query(sql, params === undefined ? undefined : [...params]);
      return { rows: result.rows as R[], rowCount: result.rowCount };
    },
  };
}
