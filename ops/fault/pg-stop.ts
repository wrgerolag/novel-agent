/**
 * pg-stop —— 仅作用于 5433 测试实例的故障注入（S2-QA-03）。
 *
 * 纪律（硬）：
 * - 只允许端口 5433、库名 novel_agent*；
 * - **禁止** 5432 / `postgresql-x64-16`；
 * - 执行前打印「影响的库 / 连接数」；未加 `--yes` 只做 plan（dry-run）；
 * - `stop-immediate` 必须显式 `--data-dir`（走 PgProbe，禁止裸 pg_ctl stop）。
 *
 * 用法：
 *   tsx ops/fault/pg-stop.ts --action=plan
 *   tsx ops/fault/pg-stop.ts --action=terminate --yes
 *   tsx ops/fault/pg-stop.ts --action=stop-immediate --data-dir=<5433 测试集群目录> --yes
 */
'use strict';

import { Client } from 'pg';

import { PgProbe, TEST_CLUSTER_PORT } from '../../packages/storage/src/probes/pg-cluster-probe';
import { assertPostgresTestTarget, assertSafeCommand, planLines } from './guard';

const DEFAULT_TARGET = 'postgres://postgres:1234@127.0.0.1:5433/novel_agent_test_main';

function arg(key: string, fallback: string): string {
  const hit = process.argv.find((item) => item.startsWith(`--${key}=`));
  return hit === undefined ? fallback : hit.slice(key.length + 3);
}

function hasFlag(key: string): boolean {
  return process.argv.includes(`--${key}`);
}

async function main(): Promise<void> {
  const target = arg('target', DEFAULT_TARGET);
  const action = arg('action', 'plan');
  const url = assertPostgresTestTarget(target);
  const port = Number(url.port === '' ? '5432' : url.port);
  if (port !== TEST_CLUSTER_PORT) throw new Error('端口护栏失效');

  const client = new Client({ connectionString: target });
  await client.connect();
  const server = await client.query<{ db: string }>('SELECT current_database() AS db');
  const databases = await client.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
  );
  const connections = await client.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname IS NOT NULL',
  );
  const targetConnections = await client.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()',
  );
  const lines = planLines({
    kind: 'postgres',
    action,
    host: url.hostname,
    port,
    databases: databases.rows.map((row) => row.datname),
    connections: connections.rows[0]?.n ?? 0,
    note: `目标库 ${server.rows[0]?.db ?? '?'}（本库连接 ${String(targetConnections.rows[0]?.n ?? 0)}）`,
  });
  for (const line of lines) console.log(line);

  if (action === 'plan' || !hasFlag('yes')) {
    console.log('[fault] dry-run：未执行任何变更。确认无误后加 --yes。');
    await client.end();
    return;
  }

  if (action === 'terminate') {
    const killed = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
       ) k`,
    );
    console.log(`[fault] 已踢连接：${String(killed.rows[0]?.n ?? 0)} 个（仅当前库）`);
    await client.end().catch(() => undefined);
    return;
  }

  if (action === 'stop-immediate') {
    const dataDir = arg('data-dir', '');
    if (dataDir === '') throw new Error('stop-immediate 必须显式 --data-dir（禁止裸 pg_ctl stop）');
    assertSafeCommand(['pg_ctl.exe', '-D', dataDir, 'stop', '-m', 'immediate']);
    await client.end().catch(() => undefined);
    const probe = new PgProbe({ dataDir, port: TEST_CLUSTER_PORT });
    probe.stopImmediate();
    console.log('[fault] 已对 5433 测试集群执行 stop -m immediate');
    return;
  }

  await client.end().catch(() => undefined);
  throw new Error(`未知 action：${action}（plan/terminate/stop-immediate）`);
}

void main().catch((error: unknown) => {
  console.error(`[pg-stop] 拒绝/失败：${(error as Error).message}`);
  process.exitCode = 1;
});
