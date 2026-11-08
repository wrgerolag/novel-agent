#!/usr/bin/env tsx
/**
 * ops/ref-profiles —— 参考书「书籍画像」批量补齐 / 单本重建（0052_ref_profiles）。
 *
 * 画像是新建向导参考书推荐层的离线底座：书名 + 均匀抽样章节标题 + 5 段正文节选，
 * 嵌一次得一条画像向量。新书解析会自动建画像；本脚本负责**存量书补齐**与换模型后的重建。
 *
 * 口径：
 * - 默认只补「ready 但还没有当前嵌入模型画像」的书（`listRefsNeedingProfile` 同口径）；
 * - 文本没变的书（source_hash 一致）自动跳过，不重复烧嵌入——重嵌结果相同，没必要烧；
 * - `--force` 把全部 ready 书纳入处理（文本没变的仍按指纹跳过）；
 * - `--ref=<refId>` 单本重建（可多次传，不受「无画像」条件限制）；`--dry-run` 只列待补清单；
 * - 一本失败不影响其它本，最后汇总并以非 0 退出。
 *
 * 用法：
 *   pnpm ops:ref-profiles [--target=dev|test|e2e] [--ref=<refId>]...
 *                         [--limit=0] [--force] [--dry-run]
 *
 * 退出码：0 全部成功；1 有书失败；2 嵌入模型不可用。
 */
'use strict';

import { join } from 'node:path';

import { createAuthoringStore, createPgPool, createRepositories } from '@novel/storage';
import { EncryptedFileVault } from '@novel/storage';
import {
  buildRefProfile,
  loadConfig,
  resolveEmbeddingProvider,
} from '@novel/server';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

function argsOf(argv: readonly string[], name: string): string[] {
  return argv
    .filter((arg) => arg.startsWith(`--${name}=`))
    .map((arg) => arg.slice(`--${name}=`.length));
}

function flagOn(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

interface BookRow extends Record<string, unknown> {
  id: string;
  title: string;
  status: string;
  profiled: boolean;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const repos = createRepositories(pool, { dataDir: config.dataDir });
  const store = createAuthoringStore(pool as never);

  const force = flagOn(argv, 'force');
  const dryRun = flagOn(argv, 'dry-run');
  const onlyRefs = argsOf(argv, 'ref');
  const limitRaw = Number(argOf(argv, 'limit') ?? '0');
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Number.MAX_SAFE_INTEGER;

  const vault = new EncryptedFileVault({
    dir: join(config.dataDir, 'keys'),
    warn: (message) => process.stderr.write(`${message}\n`),
  });
  const provider = await resolveEmbeddingProvider(repos, vault, {
    platformKeys: config.platformKeys,
    onWarn: (message) => process.stderr.write(`${message}\n`),
  });
  if (provider === null) {
    process.stderr.write(
      '❌ 没有可用的嵌入模型（或维度与库内 halfvec(2560) 不符）；先配 model_configs kind=embedding\n',
    );
    await pool.end();
    process.exitCode = 2;
    return;
  }
  const modelId = provider.modelId ?? null;
  process.stderr.write(
    `嵌入模型：${provider.provider}/${provider.model}（dim=${String(provider.dim)}，model_id=${String(modelId)}）\n`,
  );

  // 待办清单：--ref 指定单本（不受「无画像」条件限制）；--force = 全部 ready 书；
  // 默认 = ready 且没有当前模型画像。参数个数跟着 SQL 分支走：PG 对多传的参数会报错。
  const scopeSql =
    onlyRefs.length > 0
      ? 'r.id = ANY($2::uuid[])'
      : force
        ? "r.status = 'ready'"
        : "r.status = 'ready' AND rp.ref_id IS NULL";
  const queryParams: unknown[] = onlyRefs.length > 0 ? [modelId, onlyRefs] : [modelId];
  const books = await pool.query<BookRow>(
    `SELECT r.id, r.title, r.status,
            (rp.ref_id IS NOT NULL) AS profiled
       FROM refs r
       LEFT JOIN ref_profiles rp ON rp.ref_id = r.id AND rp.model_id IS NOT DISTINCT FROM $1::uuid
      WHERE ${scopeSql}
      ORDER BY r.created_at, r.id`,
    queryParams,
  );
  const rows = books.rows.slice(0, limit);
  process.stderr.write(
    `库中书 ${String(books.rows.length)} 本待处理` +
      `${force ? '（--force 全量重建）' : ''}${dryRun ? '（dry-run，不写库）' : ''}\n`,
  );
  if (dryRun) {
    for (const row of rows) {
      process.stderr.write(
        `  · ${row.title}（${row.id.slice(0, 8)}）：status=${row.status}，画像${row.profiled ? '已有（将重算比对）' : '缺失'}`,
      );
      process.stderr.write('\n');
    }
    await pool.end();
    return;
  }

  let built = 0;
  let unchanged = 0;
  let failed = 0;
  const startedAt = Date.now();
  for (const row of rows) {
    const label = `${row.title}（${row.id.slice(0, 8)}）`;
    const bookStart = Date.now();
    try {
      const outcome = await buildRefProfile({ store, provider, refId: row.id });
      if (outcome.status === 'built') {
        built += 1;
        process.stderr.write(`✅ ${label}：画像已建（${String(outcome.chars)} 字），${String(Date.now() - bookStart)}ms\n`);
      } else if (outcome.status === 'unchanged') {
        unchanged += 1;
        process.stderr.write(`↷ ${label}：文本未变，跳过重嵌\n`);
      } else {
        failed += 1;
        process.stderr.write(`⚠️ ${label}：${outcome.status}\n`);
      }
    } catch (error) {
      failed += 1;
      process.stderr.write(`❌ ${label}：${(error as Error).message}\n`);
    }
  }

  await pool.end();
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  process.stderr.write(
    `合计：处理 ${String(rows.length)} 本，新建 ${String(built)}，跳过 ${String(unchanged)}，失败 ${String(failed)}，耗时 ${seconds}s\n`,
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`ops:ref-profiles 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
