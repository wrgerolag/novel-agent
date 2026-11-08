/**
 * PG 连接池（架构 §3.4 / AR-11）。
 *
 * 硬约束：max=10；application_name='novel-agent'（便于 pg_stat_activity 泄漏排查）。
 * UnitOfWork 的强制 release() 语义由 S1-DATA-02 落地，本文件只提供池构造。
 */
'use strict';

import { Pool, type PoolClient, type PoolConfig } from 'pg';

/** novel-agent 专用 application_name（AR-11：本项目连接数 >20 视为泄漏）。 */
export const NOVEL_APPLICATION_NAME = 'novel-agent';

/**
 * 连接池类型别名（ADR-21 的缝）：上游（server 等）经 `@novel/storage` 引用本类型，
 * **不直接 import `pg`**——连类型也不直达，保证驱动依赖只存在于 drivers 层
 * （dependency-cruiser 规则⑤对 type-only import 同样生效，tsPreCompilationDeps 已启用）。
 */
export type PgPool = Pool;

/**
 * 服务端语句级护栏（毫秒）。
 *
 * 背景：此前池只配了 max / connectionTimeout / idleTimeout，任何一条跑飞的 SQL
 * （大书 `word_similarity` 全量算分、usage 大表 GROUP BY、异常未提交事务占着行锁）
 * 都会一直占住 10 个连接里的一格，打满后整个服务不可用且没有 503 触发点。
 * 默认给得偏宽松，只兜「真卡死」，不掐正常的大书查询；需要更严的部署可覆盖。
 */
export interface PgPoolTimeouts {
  readonly statementMs?: number;
  readonly idleInTransactionMs?: number;
  readonly lockMs?: number;
}

export const DEFAULT_STATEMENT_TIMEOUT_MS = 120_000;
export const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 15_000;

/**
 * 构造连接池（参数显式化，连接字符串由 config 层传入）。
 *
 * **必须注册 `error` 监听**（架构 §10 EX-22 的捕获层写了「全局 `pool.on('error')`」，
 * 此前代码里没有）：`pg` 在被服务端杀掉空闲连接（本机重启 `postgresql-x64-16`、
 * `pg_terminate_backend`、`pg_restore --clean`）后会在池上 emit `error`；
 * **无监听即 uncaughtException，整个服务崩溃**，而 EX-22 要求的是「503 只读降级、进程不退出」。
 */
export function createPgPool(
  connectionString: string,
  max = 10,
  onError?: (error: Error) => void,
  timeouts: PgPoolTimeouts = {},
): Pool {
  const config: PoolConfig = {
    connectionString,
    max,
    application_name: NOVEL_APPLICATION_NAME,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30_000,
    // PG 服务端消息（如「数据库 "novel_agent" 不存在」）按 UTF8 解码，避免 Windows 控制台乱码
    client_encoding: 'UTF8',
    // 三条服务端护栏：单条语句 / 事务内空转 / 等锁。缺了它们，一条跑飞的查询
    // 或忘了提交的事务会永久占住连接与行锁，max=10 打满后整个服务不可用。
    // probes/pg/probe.ts 的 `SET LOCAL statement_timeout` 仍可按需覆盖本会话。
    statement_timeout: timeouts.statementMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout:
      timeouts.idleInTransactionMs ?? DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    lock_timeout: timeouts.lockMs ?? DEFAULT_LOCK_TIMEOUT_MS,
  };
  const pool = new Pool(config);
  pool.on('error', (error: Error) => {
    // 空闲连接被杀：pg 的 idleListener 把它转发到池上。可用性判定仍归 DbProbe.ping()（下一轮即转 503）。
    onError?.(error);
  });
  // **已 checkout 的客户端不在 idleListener 覆盖范围内**（事务/请求进行中连接被杀时，
  // `pg` 只在客户端对象上 emit `error`）。这里给每个新客户端挂上监听，否则同样炸进程。
  pool.on('connect', (client: PoolClient) => {
    client.on('error', (error: Error) => {
      onError?.(error);
    });
  });
  return pool;
}
