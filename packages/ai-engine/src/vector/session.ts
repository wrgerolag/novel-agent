/**
 * 向量检索会话（ADR-05 v1.4 的关键实现约束，C5）。
 *
 * 必须逐条做到：
 * 1. 同一个 `client` 上 `LOAD 'vector'` → `SET hnsw.ef_search` →
 *    `SET hnsw.iterative_scan` → `SHOW` 断言（**禁止 `SET LOCAL`**：
 *    自动提交下只告警不生效；`pool.query` 还可能落在不同连接）；
 * 2. `finally` 里 `RESET` + `release()`，参数不泄漏给池里的下一个请求；
 * 3. 精确扫描对拍时同时关闭 indexscan / bitmapscan / indexonlyscan，
 *    否则「关索引」可能只是换了另一种索引，对拍会假通过。
 */
'use strict';

import type { SqlDb, SqlSession } from '../sql/db';
import { RetrievalError } from './errors';

export type IterativeScanMode = 'off' | 'relaxed_order' | 'strict_order';

export interface VectorSessionOptions {
  readonly efSearch?: number;
  readonly iterativeScan?: IterativeScanMode;
  /** true = 走精确扫描（关闭三类索引），不设置 HNSW GUC。 */
  readonly exact?: boolean;
  /**
   * true = 关闭 Seq Scan（`enable_seqscan=off`）。
   *
   * 只给「索引可选择性」验收用：小表上 planner 会理性地选 Seq Scan，
   * 但那样就无法证明 cast 与 opclass 匹配（写错 opclass 时同样静默退化）。
   */
  readonly forceIndex?: boolean;
}

export interface VectorSessionInfo {
  readonly efSearch: number | null;
  readonly iterativeScan: string | null;
  readonly exact: boolean;
}

export const DEFAULT_EF_SEARCH = 40;
export const DEFAULT_ITERATIVE_SCAN: IterativeScanMode = 'relaxed_order';

function assertEfSearch(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw new RetrievalError('E_RETRIEVAL_GUC', `hnsw.ef_search 非法：${String(value)}（允许 1–1000）`);
  }
  return value;
}

function readShowValue(rows: readonly Record<string, unknown>[], key: string): string {
  const row = rows[0];
  if (row === undefined) throw new Error(`SHOW ${key} 没有返回行`);
  return String(row[key] ?? '');
}

/**
 * 在专属连接上执行一次检索。`fn` 内拿到的 session 已自证 GUC 生效。
 */
export async function withVectorSession<T>(
  db: SqlDb,
  options: VectorSessionOptions,
  fn: (session: SqlSession, info: VectorSessionInfo) => Promise<T>,
): Promise<T> {
  const efSearch = assertEfSearch(options.efSearch ?? DEFAULT_EF_SEARCH);
  const iterativeScan = options.iterativeScan ?? DEFAULT_ITERATIVE_SCAN;
  const exact = options.exact === true;
  const forceIndex = options.forceIndex === true && !exact;
  const session = await db.connect();

  let gucReady = false;
  try {
    try {
      // 新会话里 vector 类型的 GUC 可能是 placeholder（SHOW 报「未认可的配置参数」）
      await session.query("LOAD 'vector'");
    } catch (error) {
      throw new RetrievalError('E_RETRIEVAL_GUC', `LOAD 'vector' 失败：${(error as Error).message}`, {
        cause: error,
        hints: ['确认 vector 扩展已安装（≥0.8.0）', '确认当前用户可以 LOAD 该库'],
      });
    }

    let info: VectorSessionInfo;
    let verifiedIterativeScan = '';
    if (exact) {
      await session.query('SET enable_indexscan = off');
      await session.query('SET enable_bitmapscan = off');
      await session.query('SET enable_indexonlyscan = off');
      info = { efSearch: null, iterativeScan: null, exact: true };
    } else {
      try {
        await session.query(`SET hnsw.ef_search = ${String(efSearch)}`);
        await session.query(`SET hnsw.iterative_scan = ${iterativeScan}`);
        const efShow = await session.query('SHOW hnsw.ef_search');
        const iterShow = await session.query('SHOW hnsw.iterative_scan');
        const efValue = Number.parseInt(readShowValue(efShow.rows, 'hnsw.ef_search'), 10);
        verifiedIterativeScan = readShowValue(iterShow.rows, 'hnsw.iterative_scan');
        if (efValue !== efSearch || verifiedIterativeScan !== iterativeScan) {
          throw new RetrievalError(
            'E_RETRIEVAL_GUC',
            `HNSW GUC 自证失败：ef_search=${String(efValue)}（期望 ${String(efSearch)}）、iterative_scan=${verifiedIterativeScan}（期望 ${iterativeScan}）`,
            {
              hints: ['禁止使用 SET LOCAL', '确认 pgvector ≥0.8.0（iterative_scan 才存在）'],
            },
          );
        }
      } catch (error) {
        if (error instanceof RetrievalError) throw error;
        throw new RetrievalError(
          'E_RETRIEVAL_GUC',
          `设置 HNSW GUC 失败（pgvector 版本或权限问题）：${(error as Error).message}`,
          {
            cause: error,
            hints: ['确认 pgvector ≥0.8.0', '确认在专用连接上执行 SET/SHOW'],
          },
        );
      }
      if (forceIndex) {
        // 排序关掉：只留 HNSW 一条「已排序」访问路径，计划断言才有确定性
        await session.query('SET enable_seqscan = off');
        await session.query('SET enable_sort = off');
      }
      info = { efSearch, iterativeScan: verifiedIterativeScan, exact: false };
    }

    gucReady = true;
    return await fn(session, info);
  } finally {
    if (gucReady) {
      if (exact) {
        await session.query('RESET enable_indexscan').catch(() => undefined);
        await session.query('RESET enable_bitmapscan').catch(() => undefined);
        await session.query('RESET enable_indexonlyscan').catch(() => undefined);
      } else {
        if (forceIndex) {
          await session.query('RESET enable_seqscan').catch(() => undefined);
          await session.query('RESET enable_sort').catch(() => undefined);
        }
        await session.query('RESET hnsw.ef_search').catch(() => undefined);
        await session.query('RESET hnsw.iterative_scan').catch(() => undefined);
      }
    }
    session.release();
  }
}
