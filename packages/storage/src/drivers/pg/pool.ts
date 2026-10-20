/**
 * PG 连接池（架构 §3.4 / AR-11）。
 *
 * 硬约束：max=10；application_name='novel-agent'（便于 pg_stat_activity 泄漏排查）。
 * UnitOfWork 的强制 release() 语义由 S1-DATA-02 落地，本文件只提供池构造。
 */
'use strict';

import { Pool, type PoolConfig } from 'pg';

/** novel-agent 专用 application_name（AR-11：本项目连接数 >20 视为泄漏）。 */
export const NOVEL_APPLICATION_NAME = 'novel-agent';

/**
 * 连接池类型别名（ADR-21 的缝）：上游（server 等）经 `@novel/storage` 引用本类型，
 * **不直接 import `pg`**——连类型也不直达，保证驱动依赖只存在于 drivers 层
 * （dependency-cruiser 规则⑤对 type-only import 同样生效，tsPreCompilationDeps 已启用）。
 */
export type PgPool = Pool;

/** 构造连接池（参数显式化，连接字符串由 config 层传入）。 */
export function createPgPool(connectionString: string, max = 10): Pool {
  const config: PoolConfig = {
    connectionString,
    max,
    application_name: NOVEL_APPLICATION_NAME,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30_000,
    // PG 服务端消息（如「数据库 "novel_agent" 不存在」）按 UTF8 解码，避免 Windows 控制台乱码
    client_encoding: 'UTF8',
  };
  return new Pool(config);
}
