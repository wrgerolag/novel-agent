/**
 * QA-01 独立 PG 测试实例（5433）—— initdb 到**项目外临时目录**。
 *
 * 纪律：
 * - 绝不操作 postgresql-x64-16（用户 5432 服务）；启动/停止只经 PgProbe 的 5433 护栏；
 * - 数据目录在 os.tmpdir() 下，不写仓库；listen_addresses=localhost；
 * - 建 `novel_agent_test_main`（test_ 前缀，匹配 QA-01 白名单）与 `novel_agent_e2e`；
 * - 可重复执行：已初始化则只确保启动与建库。
 */
'use strict';

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgProbe, TEST_CLUSTER_PORT } from '../packages/storage/src/probes/pg-cluster-probe';

const PG_BIN = 'C:/Program Files/PostgreSQL/16/bin';
const INITDB = `${PG_BIN}/initdb.exe`;
const PSQL = `${PG_BIN}/psql.exe`;
const DATA_DIR = join(tmpdir(), 'novel-agent-pg-test');
const LOG_FILE = join(DATA_DIR, 'test-cluster.log');
const DB_NAMES = ['novel_agent_test_main', 'novel_agent_e2e'] as const;

function psql(database: string, sql: string): string {
  return execFileSync(
    PSQL,
    ['-h', '127.0.0.1', '-p', String(TEST_CLUSTER_PORT), '-U', 'postgres', '-d', database, '-tAc', sql],
    { encoding: 'utf8' },
  ).trim();
}

function ensureInitdb(): void {
  if (existsSync(join(DATA_DIR, 'PG_VERSION'))) return;
  mkdirSync(DATA_DIR, { recursive: true });
  execFileSync(
    INITDB,
    [
      '-D',
      DATA_DIR,
      '-U',
      'postgres',
      '--auth=trust',
      '--encoding=UTF8',
      '--locale=C',
    ],
    { stdio: 'inherit' },
  );
  const confPath = join(DATA_DIR, 'postgresql.conf');
  const conf = readFileSync(confPath, 'utf8');
  const lines: string[] = [];
  if (!/^\s*port\s*=/m.test(conf)) lines.push(`port = ${String(TEST_CLUSTER_PORT)}`);
  if (!/^\s*listen_addresses\s*=/m.test(conf)) lines.push("listen_addresses = 'localhost'");
  if (!/^\s*max_connections\s*=/m.test(conf)) lines.push('max_connections = 100');
  if (lines.length > 0) appendFileSync(confPath, `\n# novel-agent QA-01 test cluster\n${lines.join('\n')}\n`, 'utf8');
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ensureRunning(): void {
  const probe = new PgProbe({ dataDir: DATA_DIR, port: TEST_CLUSTER_PORT, logFile: LOG_FILE });
  if (!probe.status()) probe.start();
  // PgProbe.status 只表示进程在；崩溃恢复期间仍会拒绝连接。用 pg_isready 静默轮询，
  // 首次恢复可能超过 30s（实测 32s），给 60s 窗口。
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      execFileSync(
        `${PG_BIN}/pg_isready.exe`,
        ['-h', '127.0.0.1', '-p', String(TEST_CLUSTER_PORT), '-U', 'postgres'],
        { stdio: 'ignore' },
      );
      return;
    } catch {
      sleepSync(200);
    }
  }
  throw new Error('5433 测试集群启动后 60s 内未接受连接');
}

function ensureDatabases(): void {
  for (const name of DB_NAMES) {
    const exists = psql('postgres', `SELECT 1 FROM pg_database WHERE datname = '${name}'`);
    if (exists !== '1') psql('postgres', `CREATE DATABASE ${name}`);
  }
}

function main(): void {
  console.log(`[test-pg-init] initdb：${DATA_DIR}`);
  ensureInitdb();
  console.log('[test-pg-init] 启动 5433…');
  ensureRunning();
  console.log('[test-pg-init] 建库…');
  ensureDatabases();
  console.log(
    JSON.stringify(
      {
        ok: true,
        dataDir: DATA_DIR,
        port: TEST_CLUSTER_PORT,
        databases: [...DB_NAMES],
        note: '只允许通过 5433 访问；5432 用户服务不受影响',
      },
      null,
      2,
    ),
  );
}

try {
  main();
} catch (error) {
  console.error(`test-pg-init 失败：${(error as Error).message}`);
  process.exitCode = 1;
}
