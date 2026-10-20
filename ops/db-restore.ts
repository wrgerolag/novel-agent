#!/usr/bin/env tsx
/**
 * ops/db-restore —— 从备份恢复（FR-17「从备份恢复」/ §5.4-2 升级失败回滚）。
 *
 * 用法：
 *   pnpm db:restore --file=data/backups/manual-xxx.dump [--target=test] [--clean]
 *
 * - `--clean`：先 DROP 目标库现有对象再恢复（回滚到备份的语义）；不加则要求目标库是空库
 * - **红线**：目标库只允许 novel_agent*（storage 层守卫），postgres/llm_helper/ashare_fund* 一律拒绝
 * - 恢复前校验 sha256（若 backups 表里有该文件的登记行）
 */
'use strict';

import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { loadConfig } from '@novel/server';
import { createPgPool, restoreDump, sha256File } from '@novel/storage';
import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

/** 取 `--file=` 参数（必填）。 */
function parseFile(argv: readonly string[]): string {
  const flag = argv.find((arg) => arg.startsWith('--file='));
  if (flag === undefined) throw new Error('缺少 --file=<备份文件路径>');
  const path = flag.slice('--file='.length);
  if (!existsSync(path)) throw new Error(`备份文件不存在：${path}`);
  return path;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig();
  const target = parseTarget(argv, 'test');
  const url = resolveTargetUrl(config, target);
  const file = parseFile(argv);
  const clean = argv.includes('--clean');

  const actualSha = await sha256File(file);
  const pool = createPgPool(url);
  let registeredSha: string | null = null;
  try {
    const rows = await pool.query<{ sha256: string | null }>(
      'SELECT sha256 FROM backups WHERE path LIKE $1 ORDER BY created_at DESC LIMIT 1',
      [`%${basename(file)}`],
    );
    registeredSha = rows.rows[0]?.sha256 ?? null;
  } catch {
    registeredSha = null; // backups 表不存在（空库恢复）
  } finally {
    await pool.end().catch(() => undefined);
  }
  if (registeredSha !== null && registeredSha !== actualSha) {
    throw new Error(`备份文件 sha256 与登记不一致（疑似被改动/损坏）：${file}`);
  }

  const result = await restoreDump({ dumpPath: file, targetUrl: url, clean });
  process.stdout.write(
    `${JSON.stringify(
      {
        target,
        database: result.database ?? targetDatabaseName(target),
        file,
        sha256: actualSha,
        clean,
        registeredShaVerified: registeredSha === null ? 'unregistered' : 'ok',
      },
      null,
      2,
    )}\n`,
  );
}

void main().catch((error: unknown) => {
  process.stderr.write(`db-restore 失败：${(error as Error).message}\n`);
  process.exit(1);
});
