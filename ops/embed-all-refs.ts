#!/usr/bin/env tsx
/**
 * ops/embed-all-refs —— 把库里的参考书批量嵌入 `chunk_vec`（共享素材池的灌入口）。
 *
 * 口径：
 * - 只处理 `status='ready'` 的书（还没解析完的书没有分块，嵌不了）；
 * - **已嵌满的书默认跳过**（分块数 = 向量数），重复运行不重复烧 CPU；
 *   换嵌入模型/想强制重嵌时加 `--force`（会全量重跑，注意耗时）；
 * - 维度不符 / 没有可用嵌入模型 → 明确失败退出（不静默产出一堆没向量的书）；
 * - 一本失败不影响其它本，最后汇总并以非 0 退出，便于 cron/脚本判断。
 *
 * 用法：
 *   pnpm ops:embed-all-refs [--target=dev|test|e2e] [--ref=<refId>]
 *                           [--batch=32] [--concurrency=4] [--limit=0]
 *                           [--force] [--dry-run] [--provider=model|fake]
 *
 * 退出码：0 全部成功；1 有书失败；2 嵌入模型不可用。
 */
'use strict';

import { join } from 'node:path';

import {
  asSqlDb,
  createHashEmbeddingProvider,
  embedRefChunks,
  type EmbeddingProvider,
} from '@novel/ai-engine';
import { EncryptedFileVault, createAuthoringStore, createPgPool, createRepositories } from '@novel/storage';
import { buildRefProfile, loadConfig, resolveEmbeddingProvider } from '@novel/server';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

function flagOn(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

interface BookRow extends Record<string, unknown> {
  id: string;
  title: string;
  chunk_count: number;
  vector_count: number;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const sql = asSqlDb(pool);
  const repos = createRepositories(pool, { dataDir: config.dataDir });
  const store = createAuthoringStore(pool as never);

  const providerFlag = argOf(argv, 'provider') ?? 'model';
  let provider: EmbeddingProvider | null = null;
  if (providerFlag === 'fake') {
    provider = createHashEmbeddingProvider();
    process.stderr.write('嵌入提供方：hash（仅离线自检，语义召回不成立）\n');
  } else {
    const vault = new EncryptedFileVault({
      dir: join(config.dataDir, 'keys'),
      warn: (message) => process.stderr.write(`${message}\n`),
    });
    provider = await resolveEmbeddingProvider(repos, vault, {
      platformKeys: config.platformKeys,
      onWarn: (message) => process.stderr.write(`${message}\n`),
    });
  }
  if (provider === null) {
    process.stderr.write(
      '❌ 没有可用的嵌入模型（或维度与库内 halfvec(2560) 不符）；先配 model_configs kind=embedding\n',
    );
    await pool.end();
    process.exitCode = 2;
    return;
  }
  process.stderr.write(
    `嵌入模型：${provider.provider}/${provider.model}（dim=${String(provider.dim)}）\n`,
  );

  const onlyRef = argOf(argv, 'ref');
  const batchSize = Math.max(1, Number(argOf(argv, 'batch') ?? '32'));
  const concurrency = Math.max(1, Number(argOf(argv, 'concurrency') ?? '4'));
  const limitRaw = Number(argOf(argv, 'limit') ?? '0');
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Number.MAX_SAFE_INTEGER;
  const force = flagOn(argv, 'force');
  const dryRun = flagOn(argv, 'dry-run');

  // 分块数与向量数一起取：一次查询就能判断「是否已嵌满」
  const books = await pool.query<BookRow>(
    `SELECT r.id,
            r.title,
            (SELECT count(*)::int FROM ref_chunks rc WHERE rc.ref_id = r.id) AS chunk_count,
            (SELECT count(*)::int FROM chunk_vec cv WHERE cv.scope = 'ref' AND cv.scope_id = r.id) AS vector_count
       FROM refs r
      WHERE r.status = 'ready'
        ${onlyRef === null ? '' : 'AND r.id = $1::uuid'}
      ORDER BY r.created_at, r.id`,
    onlyRef === null ? [] : [onlyRef],
  );

  const pending = books.rows.filter((row) => force || row.vector_count < row.chunk_count);
  process.stderr.write(
    `库中书 ${String(books.rows.length)} 本，待嵌 ${String(pending.length)} 本` +
      `${force ? '（--force 全量重嵌）' : ''}${dryRun ? '（dry-run，不写库）' : ''}\n`,
  );
  if (dryRun) {
    for (const row of pending.slice(0, limit)) {
      process.stderr.write(
        `  · ${row.title}：分块 ${String(row.chunk_count)}，已有向量 ${String(row.vector_count)}\n`,
      );
    }
    await pool.end();
    return;
  }

  let failed = 0;
  let totalChunks = 0;
  let totalEmbedded = 0;
  let processed = 0;
  const startedAt = Date.now();

  for (const row of pending) {
    if (processed >= limit) break;
    processed += 1;
    const label = `${row.title}（${row.id.slice(0, 8)}）`;
    const bookStart = Date.now();
    let lastReport = 0;
    try {
      const result = await embedRefChunks(sql, {
        refId: row.id,
        provider,
        batchSize,
        concurrency,
        onProgress: (done, total) => {
          // 每 10% 报一次，长任务时不至于像卡死
          const step = Math.max(1, Math.floor(total / 10));
          if (done - lastReport >= step || done === total) {
            lastReport = done;
            process.stderr.write(`    ${label} ${String(done)}/${String(total)} 块\n`);
          }
        },
      });
      totalChunks += result.chunkCount;
      totalEmbedded += result.embedded;
      process.stderr.write(
        `✅ ${label}：${String(result.embedded)}/${String(result.chunkCount)} 块，` +
          `清理陈旧 ${String(result.staleDeleted)}，${String(Date.now() - bookStart)}ms\n`,
      );
      // 画像：向量齐了顺手建/刷（推荐层的离线底座，一条 ~3000 字的嵌入）。
      // 失败不挡批处理：书本身是 ready 的，只影响推荐层——打提醒，别静默。
      try {
        const profileOutcome = await buildRefProfile({ store, provider, refId: row.id });
        if (profileOutcome.status === 'built') {
          process.stderr.write(`    画像已建（${String(profileOutcome.chars)} 字）\n`);
        } else if (profileOutcome.status !== 'unchanged') {
          process.stderr.write(`    ⚠️ 画像未建立：${profileOutcome.status}\n`);
        }
      } catch (profileError) {
        process.stderr.write(`    ⚠️ 画像构建失败：${(profileError as Error).message}\n`);
      }
    } catch (error) {
      failed += 1;
      process.stderr.write(`❌ ${label}：${(error as Error).message}\n`);
    }
  }

  await pool.end();
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  process.stderr.write(
    `合计：处理 ${String(processed)} 本，分块 ${String(totalChunks)}，嵌入 ${String(totalEmbedded)}，` +
      `失败 ${String(failed)} 本，耗时 ${seconds}s\n`,
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`ops:embed-all-refs 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
