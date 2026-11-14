#!/usr/bin/env tsx
/**
 * ops/verify-prompt-registry —— P0-1 注册表与运行中模板库的一致性实证。
 *
 * 注册表是「有哪些模板」的单一事实源；迁移 SQL 是历史播种（既成事实，不回改）。
 * 本脚本连库查 active key，与 `dbTemplateKeys()` 对比：
 *   - 一致 → 退出 0，打印两份清单与数量；
 *   - 不一致 → 退出 1，列出「库里有但注册表没有」与「注册表有但库里没有」，
 *     并给出缺失 key 的播种语句骨架（由 `renderSeedSql` 生成）。
 *
 * 用法：
 *   pnpm ops:verify-prompt-registry --target=dev
 *   pnpm tsx ops/verify-prompt-registry.ts --emit-seed=L4.new_task
 */
'use strict';

import { loadConfig } from '@novel/server';
import { createPgPool } from '@novel/storage';
import { dbTemplateKeys, renderSeedSql } from '@novel/prompt-kit';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const emit = argv.find((arg) => arg.startsWith('--emit-seed='));
  if (emit !== undefined) {
    const key = emit.slice('--emit-seed='.length);
    const sql = renderSeedSql(key);
    if (sql === null) {
      process.stderr.write(`注册表里没有 key=${key}\n`);
      process.exit(1);
    }
    process.stdout.write(`${sql}\n`);
    return;
  }

  const target = parseTarget(argv);
  const config = loadConfig();
  const pool = createPgPool(resolveTargetUrl(config, target));
  let rows: readonly { key: string }[];
  try {
    rows = await pool
      .query<{ key: string }>(
        "SELECT key FROM prompt_templates WHERE status = 'active' AND scope = 'global' ORDER BY key",
      )
      .then((result) => result.rows);
  } finally {
    await pool.end().catch(() => undefined);
  }

  const dbKeys = rows.map((row) => row.key).sort();
  const registryKeys = [...dbTemplateKeys()].sort();
  const onlyInDb = dbKeys.filter((key) => !registryKeys.includes(key));
  const onlyInRegistry = registryKeys.filter((key) => !dbKeys.includes(key));
  const ok = onlyInDb.length === 0 && onlyInRegistry.length === 0;

  const report = {
    ok,
    target,
    dbActiveKeys: dbKeys.length,
    registryDbKeys: registryKeys.length,
    onlyInDb,
    onlyInRegistry,
    seedHints: onlyInRegistry.map((key) => renderSeedSql(key)),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(ok ? 0 : 1);
}

void main().catch((error: unknown) => {
  process.stderr.write(`verify-prompt-registry 失败：${(error as Error).message}\n`);
  process.exit(1);
});
