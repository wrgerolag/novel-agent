#!/usr/bin/env tsx
/**
 * ops/reconcile —— 命令行触发 PG↔Redis 对账（与 `POST /ops/reconcile` 同一份逻辑）。
 *
 * 用途：排障、POC-06 复现、以及「服务没起但想修一次」的场景（例：Redis 被清空后
 * 不想重启服务，直接 `pnpm ops:reconcile --mode=tick` 把唤醒队列补回来）。
 *
 * 用法：
 *   pnpm ops:reconcile [--target=dev|test|e2e] [--mode=tick|boot] [--json]
 *
 * 退出码：0 = 对账完成且不变式全过；1 = 不变式仍有未通过项；2 = PG 不可达。
 */
'use strict';

import { loadConfig } from '@novel/server';
import { createPgPool, createPoolExecutor, createRedisQueue, reconcileOnBoot, reconcileTick } from '@novel/storage';
import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

function flagValue(argv: readonly string[], name: string): string | undefined {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.slice(name.length + 3);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const mode = flagValue(argv, 'mode') === 'boot' ? 'boot' : 'tick';
  const jsonOnly = argv.includes('--json');

  const pool = createPgPool(resolveTargetUrl(config, target));
  const queue = createRedisQueue({
    url: config.redisUrl,
    runnerId: `ops-reconcile-${String(process.pid)}`,
  });

  try {
    await pool.query('SELECT 1');
  } catch (error) {
    process.stderr.write(`PG 不可达（EX-22）：${(error as Error).message}\n`);
    await queue.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(2);
  }

  try {
    const executor = createPoolExecutor(pool);
    const report =
      mode === 'boot'
        ? await reconcileOnBoot(executor, queue)
        : await reconcileTick(executor, queue);

    if (!jsonOnly) {
      process.stderr.write(
        [
          `目标库 ${targetDatabaseName(target)}；模式 ${report.mode}；队列后端 ${report.queueBackend}`,
          ...report.details.map(
            (d) =>
              `  [${d.step}] ${d.action} — 发现 ${String(d.drifted)} / 修复 ${String(d.repaired)}${d.note === undefined ? '' : `（${d.note}）`}`,
          ),
          ...report.invariants.checks.map(
            (c) => `  ${c.pass ? '✅' : '❌'} ${c.id} ${c.detail}`,
          ),
        ].join('\n') + '\n',
      );
    }

    process.stdout.write(
      `${JSON.stringify({ target, database: targetDatabaseName(target), ...report }, null, 2)}\n`,
    );
    if (!report.invariants.pass) process.exitCode = 1;
  } finally {
    await queue.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`ops:reconcile 失败：${(error as Error).message}\n`);
  process.exit(1);
});
