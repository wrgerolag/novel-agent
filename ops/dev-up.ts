#!/usr/bin/env tsx
/**
 * ops/dev-up —— 一键启动序（S1-INF-03 验收②；架构 §4 / §11.3）。
 *
 * 严格顺序：
 *   1. 探测 PG（经维护库 postgres 连接：**新机器上 novel_agent 尚不存在也能探测**）
 *   2. db:init（幂等建三库 + 逐库扩展——新机器一键可用，dev-up 不再要求先手动建库）
 *   3. 迁移（与 server 启动序同源实现；EX-14：篡改/失败即拒）
 *   4. 探测/拉起 Redis（8.6.3 锁定路径 + 项目独立 conf）+ AOF 生效断言
 *   5. 起服务（detached，pid 落 ops/server.pid，日志 data/logs/dev-up-server.log）
 *   6. 等 /doctor 就绪 → ops/healthcheck（同源六项，退出码透传）
 *
 * 纪律：
 * - PG 不可达 → 明确文案引导启服务（AR-09：不自动启系统服务，越权且可能被拦），退出 1
 * - Redis 绝不使用安装目录 conf、不写安装目录
 *
 * 用法：pnpm dev-up；停止：pnpm dev-down
 */
'use strict';

import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPgPool } from '@novel/storage';
import { loadConfig } from '@novel/server';
import { applyMigrations, ensureDataDirs } from '@novel/server/doctor';
import { runDbInit, withDbName } from './lib/db-init';
import { MAINTENANCE_DB } from './lib/db-allowlist';
import {
  assertRedisBinary,
  ensureRedisConf,
  ensureRedisRunning,
  probeRedis,
  REDIS_DEV_PORT,
  redisAofEnabled,
} from './lib/redis-dev';

const repoRoot = ((): string => {
  let dir = fileURLToPath(new URL('.', import.meta.url)); // ops/
  while (true) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = join(dir, '..');
    if (parent === dir) throw new Error('找不到仓库根');
    dir = parent;
  }
})();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * tsx CLI 入口（hoisted 布局下在根 node_modules）。
 * 不 spawn 'pnpm'：Windows 下 pnpm 是 .cmd shim，Node 直接 spawn 会 ENOENT
 * （2026-10-20 实测），且 shell:true 会引入引号转义问题。直接 node + tsx 最稳。
 */
const TSX_CLI = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

/**
 * 探测 PG 服务本身（连维护库 postgres，而非目标库——
 * 新机器上 novel_agent 可能还不存在，用目标库探测会误报「PG 不可达」）。
 */
async function probePgServer(databaseUrl: string): Promise<boolean> {
  const pool = createPgPool(withDbName(databaseUrl, MAINTENANCE_DB));
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

async function waitForDoctor(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:7801/doctor`);
      if (response.ok) return true;
    } catch {
      // 服务未起
    }
    await sleep(500);
  }
  return false;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const log = (msg: string): void => {
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), scope: 'dev-up', msg })}\n`);
  };

  // 1) 探测 PG 服务（不可达则引导，不自动启系统服务）
  if (!(await probePgServer(config.databaseUrl))) {
    process.stderr.write(
      'PostgreSQL 不可达：请确认服务 postgresql-x64-16 已启动（services.msc），或 .env 的 DATABASE_URL 是否正确；本脚本不自动启系统服务（AR-09）\n',
    );
    process.exit(1);
  }
  log('PG 可达');

  // 2) db:init（幂等：建库 + 逐库扩展；白名单守卫在库内实现）
  const init = await runDbInit(config.databaseUrl);
  log(
    `db:init 完成：created=${JSON.stringify(init.created)} existed=${JSON.stringify(init.existed)}`,
  );

  // 3) 迁移（与 server 启动序同源实现；EX-14：篡改/失败即拒）
  const pool = createPgPool(config.databaseUrl);
  try {
    const report = await applyMigrations(config, pool);
    log(`迁移完成：applied=${report.applied.length} already=${report.alreadyApplied.length}`);
  } finally {
    await pool.end().catch(() => undefined);
  }

  // 4) 探测/拉起 Redis（8.6.3 锁定路径 + 项目 conf）
  assertRedisBinary();
  if (await probeRedis()) {
    log('Redis 已在运行');
  } else {
    ensureRedisConf();
    const { pid, started } = await ensureRedisRunning();
    log(`Redis ${started ? '已拉起' : '已存在'}（PID ${pid}，端口 ${REDIS_DEV_PORT}）`);
  }
  if (!redisAofEnabled()) {
    process.stderr.write('Redis AOF 未开启（appendonly yes 未生效）——请检查 ops/redis-dev.conf\n');
    process.exit(1);
  }

  // 5) 起服务（detached；stdout/stderr 落 data/logs/dev-up-server.log）
  await ensureDataDirs(config); // data/logs 必须先存在，否则 openSync 失败
  const logFile = join(config.dataDir, 'logs', 'dev-up-server.log');
  const logFd = openSync(logFile, 'a');
  const child = spawn(process.execPath, [TSX_CLI, 'src/main.ts'], {
    cwd: join(repoRoot, 'packages', 'server'),
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  child.on('error', (error) => {
    process.stderr.write(`服务进程启动失败：${error.message}\n`);
    process.exit(1);
  });
  child.unref();
  closeSync(logFd);
  if (child.pid === undefined) {
    process.stderr.write('服务进程未拿到 PID（spawn 失败）\n');
    process.exit(1);
  }
  writeFileSync(join(repoRoot, 'ops', 'server.pid'), String(child.pid), 'utf8');
  log(`服务启动中（PID ${child.pid}，日志 ${logFile}）`);

  // 6) 等 /doctor 就绪
  if (!(await waitForDoctor(30_000))) {
    process.stderr.write('30s 内 /doctor 未就绪——请查看 data/logs/dev-up-server.log\n');
    process.exit(1);
  }

  // 7) healthcheck（同源六项；退出码透传）
  log('服务就绪，执行 ops/healthcheck');
  const healthcheck = spawn(process.execPath, [TSX_CLI, join(repoRoot, 'ops', 'healthcheck.ts')], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  healthcheck.on('exit', (code) => process.exit(code ?? 0));
}

void main().catch((error: unknown) => {
  process.stderr.write(`dev-up 失败：${(error as Error).message}\n`);
  process.exit(1);
});
