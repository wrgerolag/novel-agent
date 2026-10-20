/**
 * PgProbe（§3.4 数据库 seam 的生产实现；唯一允许 import `pg` 的位置之一）。
 *
 * 判据（§11 /doctor 与启动序共用）：
 * - ping：SELECT 1（2s 超时），测往返延迟；错误码映射为 DbFailCause
 * - listenAddresses：SHOW listen_addresses（db_listen_scope 告警子项；
 *   架构 §6.1 明确**不能**用 inet_server_addr() 判定）
 * - extensions：pg_extension 的 extname/extversion（vector/pg_trgm/pgcrypto）
 * - connectionCount：pg_stat_activity 中本项目连接数（AR-11）
 */
'use strict';

import { Pool } from 'pg';
import { NOVEL_APPLICATION_NAME } from './pool';
import type { DbFailCause, DbProbe, DbPingResult } from '../../probes/types';

/** PG SQLSTATE → EX-22 的 detail.cause 口径（§9.2 错误表）。 */
export function mapPgErrorCause(error: unknown): DbFailCause {
  const code = (error as { code?: string } | null)?.code;
  const errno = (error as { errno?: string | number } | null)?.errno;
  switch (code) {
    case '3D000':
      return 'database_missing';
    case '28P01':
    case '28000':
      return 'auth_failed';
    case '57P01':
      return 'admin_shutdown';
    case '53300':
      return 'pool_exhausted';
    default:
      break;
  }
  // 连接层错误：pg（node-postgres）把它们放在 error.code（不是 errno），
  // 如 connect ECONNREFUSED 127.0.0.1:5433 → code='ECONNREFUSED'。
  if (
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    errno === 'ECONNREFUSED' ||
    errno === 'EHOSTUNREACH' ||
    errno === 'ENOTFOUND' ||
    errno === 'EAI_AGAIN'
  ) {
    return 'connect_failed';
  }
  if ((error as { message?: string } | null)?.message?.includes('timeout')) {
    return 'timeout';
  }
  return 'unknown';
}

/** 带超时地执行查询（超时即拒绝，避免探测悬挂）。 */
async function queryRows<T>(
  pool: Pool,
  sql: string,
  timeoutMs: number,
): Promise<T[]> {
  const client = await pool.connect();
  try {
    // 架构 §5.4/C5 实测结论：SET LOCAL 在自动提交下**静默失效**——必须包在显式事务里。
    // 事务结束（COMMIT/ROLLBACK）后 statement_timeout 自动恢复默认，不会泄漏给池内后续查询。
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
      const result = await client.query(sql);
      await client.query('COMMIT');
      return result.rows as T[];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

/** 基于连接池构造 PgProbe。 */
export function createPgProbe(pool: Pool): DbProbe {
  return {
    async ping(timeoutMs: number): Promise<DbPingResult> {
      const started = Date.now();
      try {
        await queryRows<{ one: number }>(pool, 'SELECT 1 AS one', timeoutMs);
        return { ok: true, roundTripMs: Date.now() - started };
      } catch (error) {
        return {
          ok: false,
          cause: mapPgErrorCause(error),
          message: (error as Error).message,
        };
      }
    },
    async serverVersion(): Promise<string> {
      const rows = await queryRows<{ server_version: string }>(pool, 'SHOW server_version', 2000);
      return rows[0]?.server_version ?? 'unknown';
    },
    async listenAddresses(): Promise<string[]> {
      const rows = await queryRows<{ listen_addresses: string }>(pool, 'SHOW listen_addresses', 2000);
      const raw = rows[0]?.listen_addresses ?? '';
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    },
    async extensions(): Promise<Array<{ name: string; version: string }>> {
      const rows = await queryRows<{ extname: string; extversion: string }>(
        pool,
        'SELECT extname, extversion FROM pg_extension ORDER BY extname',
        2000,
      );
      return rows.map((r) => ({ name: r.extname, version: r.extversion }));
    },
    async connectionCount(): Promise<number> {
      const rows = await queryRows<{ count: string }>(
        pool,
        `SELECT count(*)::text AS count FROM pg_stat_activity WHERE application_name = '${NOVEL_APPLICATION_NAME}'`,
        2000,
      );
      return Number(rows[0]?.count ?? '0');
    },
  };
}
