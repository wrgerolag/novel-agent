#!/usr/bin/env tsx
/**
 * ops/embed-versions —— 给存量章节版本补「前文召回」向量（recall 段的回填口）。
 *
 * 生成链路自己只会补 96 章/次（`EMBED_VERSIONS_PER_RUN`），
 * 半成品导入或老作品第一次启用召回时需要一次全量补齐——这个脚本就是那一次。
 *
 * 口径：
 * - 只处理**当前版本**（与 `embedCurrentVersions` 一致），并清掉不属于当前版本的旧向量；
 * - 已有向量的版本不重嵌（反连 `chunk_vec` 主键），重复运行不重复烧 API；
 * - 维度不符 / 没有可用嵌入模型 → **明确失败退出**，不静默产出一堆没向量的书。
 *
 * 用法：
 *   pnpm ops:embed-versions [--target=dev|test|e2e] [--work=<workId>] [--provider=model|fake]
 *                           [--batch=16] [--concurrency=2] [--limit=0]
 *   （`--limit=0` 表示不限量；默认每次每本 0 = 全量）
 * 退出码：0 全部成功；1 有作品失败；2 嵌入模型不可用。
 */
'use strict';

import { join } from 'node:path';

import {
  asSqlDb,
  createHashEmbeddingProvider,
  embedCurrentVersions,
  type EmbeddingProvider,
} from '@novel/ai-engine';
import { EncryptedFileVault, createPgPool, createRepositories } from '@novel/storage';
import { loadConfig, resolveEmbeddingProvider } from '@novel/server';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const sql = asSqlDb(pool);
  const repos = createRepositories(pool, { dataDir: config.dataDir });
  const providerFlag = argOf(argv, 'provider') ?? 'model';

  let provider: EmbeddingProvider | null = null;
  if (providerFlag === 'fake') {
    provider = createHashEmbeddingProvider();
    process.stderr.write('嵌入提供方：hash（仅用于离线自检，语义召回不成立）\n');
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
    process.stderr.write('❌ 没有可用的嵌入模型（或维度与库内 halfvec(2560) 不符）；先配 model_configs kind=embedding\n');
    await pool.end();
    process.exitCode = 2;
    return;
  }

  const onlyWork = argOf(argv, 'work');
  const works =
    onlyWork === null
      ? await pool.query<{ id: string; title: string }>(
          `SELECT id, title FROM works WHERE deleted_at IS NULL ORDER BY created_at`,
        )
      : await pool.query<{ id: string; title: string }>(
          `SELECT id, title FROM works WHERE id = $1`,
          [onlyWork],
        );
  const batchSize = Number(argOf(argv, 'batch') ?? '16');
  const concurrency = Number(argOf(argv, 'concurrency') ?? '2');
  const limitRaw = Number(argOf(argv, 'limit') ?? '0');
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Number.MAX_SAFE_INTEGER;

  let failed = 0;
  let totalEmbedded = 0;
  for (const work of works.rows) {
    try {
      const result = await embedCurrentVersions(sql, {
        workId: work.id,
        provider,
        batchSize,
        concurrency,
        limit,
      });
      totalEmbedded += result.embedded;
      process.stderr.write(
        `✅ ${work.title}（${work.id.slice(0, 8)}）：待补 ${String(result.scanned)} 章，嵌入 ${String(result.embedded)}，清理陈旧 ${String(result.staleDeleted)}，${String(result.durationMs)}ms\n`,
      );
    } catch (error) {
      failed += 1;
      process.stderr.write(`❌ ${work.title}（${work.id.slice(0, 8)}）：${(error as Error).message}\n`);
    }
  }

  await pool.end();
  process.stderr.write(
    `合计：扫描 ${String(works.rows.length)} 本作品，新嵌入 ${String(totalEmbedded)} 个版本，失败 ${String(failed)} 本\n`,
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`ops:embed-versions 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
