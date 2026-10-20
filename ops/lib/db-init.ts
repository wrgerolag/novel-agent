/**
 * 幂等建库 + 逐库建扩展（S1-INF-03 验收① 的核心实现）。
 *
 * 与 ops/db-init.ts（命令行壳）分离，避免 import 触发副作用——
 * ops/dev-up 直接调用 runDbInit()，保证新机器一条命令可用。
 */
'use strict';

import { createPgPool, type PgPool } from '@novel/storage';
import { loadConfig } from '@novel/server';
import {
  assertManagedDatabase,
  isManagedDatabase,
  MAINTENANCE_DB,
  MANAGED_DATABASES,
} from './db-allowlist';

/** 建库结果报告（命令行输出与 dev-up 日志共用）。 */
export interface DbInitReport {
  readonly ok: true;
  readonly created: readonly string[];
  readonly existed: readonly string[];
  readonly extensions: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly note: string;
}

/** 把 DATABASE_URL 的库名替换为指定库（同主机/端口/凭据）。 */
export function withDbName(url: string, dbName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

async function databaseExists(pool: PgPool, dbName: string): Promise<boolean> {
  const result = await pool.query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists',
    [dbName],
  );
  return result.rows[0]?.exists === true;
}

async function createExtensions(pool: PgPool): Promise<Record<string, string>> {
  const versions: Record<string, string> = {};
  for (const ext of ['vector', 'pg_trgm', 'pgcrypto']) {
    await pool.query(`CREATE EXTENSION IF NOT EXISTS "${ext}"`);
    const result = await pool.query<{ extversion: string }>(
      'SELECT extversion FROM pg_extension WHERE extname = $1',
      [ext],
    );
    versions[ext] = result.rows[0]?.extversion ?? 'unknown';
  }
  return versions;
}

/**
 * 幂等建库 + 逐库建扩展。
 * @param databaseUrl 基准连接串（库名会被替换；凭据/主机/端口沿用）
 */
export async function runDbInit(databaseUrl?: string): Promise<DbInitReport> {
  // 目标库名先过正白名单（防手滑/防复制粘贴错误）
  for (const name of MANAGED_DATABASES) assertManagedDatabase(name);

  const config = loadConfig();
  const baseUrl = databaseUrl ?? config.databaseUrl;
  const maintenance = createPgPool(withDbName(baseUrl, MAINTENANCE_DB));
  const created: string[] = [];
  const existed: string[] = [];
  const extensions: Record<string, Record<string, string>> = {};

  try {
    // ① 建库（幂等）：连维护库只做目录查询 + CREATE DATABASE
    for (const dbName of MANAGED_DATABASES) {
      assertManagedDatabase(dbName); // 逐库复核（纵深防御）
      if (await databaseExists(maintenance, dbName)) {
        existed.push(dbName);
      } else {
        await maintenance.query(`CREATE DATABASE "${dbName}"`);
        created.push(dbName);
      }
    }
  } finally {
    await maintenance.end().catch(() => undefined);
  }

  // ② 逐库建扩展（含已存在的库——保证幂等且不漏）
  for (const dbName of MANAGED_DATABASES) {
    if (!isManagedDatabase(dbName)) throw new Error(`白名单外的库名：${dbName}`);
    const pool = createPgPool(withDbName(baseUrl, dbName));
    try {
      extensions[dbName] = await createExtensions(pool);
    } finally {
      await pool.end().catch(() => undefined);
    }
  }

  return {
    ok: true,
    created,
    existed,
    extensions,
    note: 'postgres/llm_helper/ashare_fund* 未触碰（白名单纪律）',
  };
}
