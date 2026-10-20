#!/usr/bin/env tsx
/**
 * ops/db-init —— 幂等建库 + 建扩展（S1-INF-03 验收①，命令行壳）。
 *
 * 实现见 ops/lib/db-init.ts（dev-up 复用同一实现，保证「一条命令」可用）。
 *
 * - 建库 novel_agent / novel_agent_test / novel_agent_e2e（幂等：已存在则跳过，
 *   二次执行 0 报错 0 副作用）
 * - 每库各自 CREATE EXTENSION IF NOT EXISTS vector, pg_trgm, pgcrypto
 *   （postgres 维护库未装 pg_trgm/pgcrypto，不得假设继承——逐库执行）
 * - 白名单纪律：连 postgres 维护库仅用于 CREATE DATABASE 与目录查询；
 *   postgres/llm_helper/ashare_fund* 绝不触碰
 *
 * 用法：pnpm db:init
 */
'use strict';

import { runDbInit } from './lib/db-init';

async function main(): Promise<void> {
  const report = await runDbInit();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(0);
}

void main().catch((error: unknown) => {
  process.stderr.write(`db-init 失败：${(error as Error).message}\n`);
  process.exit(1);
});
