/**
 * ops/reparse-refs —— 用当前切章规则重解析库里的参考书（并可选重嵌向量）。
 *
 * 为什么需要：切章规则改了两处（卷名前缀标题 `【书名】（卷名）第一章：…`、
 * 超长章回退切分），已导入的书是按旧规则落的库，光改代码不会生效。
 * 论坛/贴吧体例的书（整篇不写「第X章」，只用 `......` 之类装饰分隔线）此前
 * 28 万字只切出 4 章，档案抽取一章要吞 7 万字，只能整章跳过。
 *
 * 口径：
 * - 只重写派生数据（`ref_chapters` / `ref_chunks` / `chunk_vec`），不动 `refs.file_path` 指向的原文件；
 * - **挂载关系原样恢复**：`importReferenceBook` 会把书挂到 anchor 作品上，
 *   素材池里原本没挂的书跑完后仍是「库中书」，不会凭空多出 10 本挂载；
 * - 重嵌默认跟着做（分块内容变了，旧向量会指向已不存在的文本），`--no-embed` 可跳过；
 * - 默认只处理「平均每章超过 `--over` 字」的书，`--ref` 可指定单本，`--dry-run` 只列不改。
 *
 * 用法：
 *   pnpm ops:reparse-refs [--target=dev] [--over=12000] [--ref=<refId>]...
 *                          [--anchor=<workId>] [--no-embed] [--dry-run] [--limit=0]
 *
 * 退出码：0 全部成功；1 有书失败（列在末尾）。
 */
'use strict';

import { join } from 'node:path';

import {
  MAX_CHAPTER_WORDS,
  asSqlDb,
  embedRefChunks,
  importReferenceBook,
  type EmbeddingProvider,
} from '@novel/ai-engine';
import { EncryptedFileVault, createPgPool, createRepositories } from '@novel/storage';
import { loadConfig, resolveEmbeddingProvider } from '@novel/server';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

function argsOf(argv: readonly string[], name: string): string[] {
  return argv
    .filter((item) => item.startsWith(`--${name}=`))
    .map((item) => item.slice(`--${name}=`.length));
}

function flagOn(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

interface RefRow extends Record<string, unknown> {
  id: string;
  title: string;
  file_path: string;
  word_count: number;
  chapter_count: number;
  chunks: number;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const sql = asSqlDb(pool);
  const repos = createRepositories(pool, { dataDir: config.dataDir });

  const dryRun = flagOn(argv, 'dry-run');
  const skipEmbed = flagOn(argv, 'no-embed');
  const over = Math.max(1, Number(argOf(argv, 'over') ?? String(MAX_CHAPTER_WORDS)));
  const limitRaw = Number(argOf(argv, 'limit') ?? '0');
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Number.MAX_SAFE_INTEGER;
  const onlyRefs = argsOf(argv, 'ref');

  const where =
    onlyRefs.length > 0
      ? `r.id = ANY($1::uuid[])`
      : `r.status = 'ready' AND r.word_count > $1 AND r.word_count / greatest(r.chapter_count, 1) > $1`;
  const params = onlyRefs.length > 0 ? [onlyRefs] : [over];
  const picked = await pool.query<RefRow>(
    `SELECT r.id, r.title, r.file_path, r.word_count, r.chapter_count,
            (SELECT count(*)::int FROM ref_chunks c WHERE c.ref_id = r.id) AS chunks
       FROM refs r
      WHERE ${where}
      ORDER BY r.word_count / greatest(r.chapter_count, 1) DESC`,
    params,
  );
  const rows = picked.rows.slice(0, limit);
  process.stderr.write(
    `命中 ${String(rows.length)} 本（口径：每章 >${String(over)} 字${
      onlyRefs.length > 0 ? ' / --ref 指定' : ''
    }）${dryRun ? '（dry-run，不写库）' : ''}\n`,
  );
  for (const row of rows) {
    process.stderr.write(
      `  · ${row.title}：${String(row.word_count)} 字 / ${String(row.chapter_count)} 章 = ` +
        `${String(Math.round(row.word_count / Math.max(1, row.chapter_count)))} 字每章，分块 ${String(row.chunks)}\n`,
    );
  }
  if (dryRun) {
    await pool.end();
    return;
  }

  let provider: EmbeddingProvider | null = null;
  if (!skipEmbed) {
    const vault = new EncryptedFileVault({
      dir: join(config.dataDir, 'keys'),
      warn: (message) => process.stderr.write(`${message}\n`),
    });
    provider = await resolveEmbeddingProvider(repos, vault, {
      platformKeys: config.platformKeys,
      onWarn: (message) => process.stderr.write(`${message}\n`),
    });
    if (provider === null) {
      process.stderr.write('❌ 没有可用嵌入模型；加 --no-embed 可只重解析\n');
      await pool.end();
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`嵌入模型：${provider.provider}/${provider.model}（dim=${String(provider.dim)}）\n`);
  }

  // anchor：importReferenceBook 需要一个作品来写挂载行；优先用书当前挂着的作品，
  // 素材池里没挂的书退回 --anchor 指定的作品，跑完再删掉这条临时挂载。
  const anchorFlag = argOf(argv, 'anchor');
  const fallbackAnchor =
    anchorFlag ??
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM works WHERE status <> 'deleted' ORDER BY created_at LIMIT 1",
      )
    ).rows[0]?.id;
  if (fallbackAnchor === undefined || fallbackAnchor === '') {
    process.stderr.write('❌ 库里没有可作 anchor 的作品（--anchor=<workId>）\n');
    await pool.end();
    process.exitCode = 1;
    return;
  }

  let failed = 0;
  let reparsed = 0;
  let reembedded = 0;
  const startedAt = Date.now();

  for (const row of rows) {
    const label = `${row.title}（${row.id.slice(0, 8)}）`;
    const bookStart = Date.now();
    try {
      const mountsBefore = await pool.query<{ work_id: string }>(
        'SELECT work_id FROM work_refs WHERE ref_id = $1',
        [row.id],
      );
      const anchor = mountsBefore.rows[0]?.work_id ?? fallbackAnchor;

      const outcome = await importReferenceBook(repos, {
        workId: anchor,
        filePath: row.file_path,
        title: row.title,
        refId: row.id,
      });
      if (!outcome.ok) throw new Error(`${outcome.code} ${outcome.message}`);

      // 恢复挂载关系：原本没挂的书，跑完仍是库中书
      const wanted = new Set(mountsBefore.rows.map((mount) => mount.work_id));
      if (!wanted.has(anchor) && wanted.size === 0) {
        await pool.query('DELETE FROM work_refs WHERE ref_id = $1 AND work_id = $2', [row.id, anchor]);
      }

      const staleChunks = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ref_chunks c
          WHERE c.ref_id = $1
            AND NOT EXISTS (SELECT 1 FROM chunk_vec cv
                             WHERE cv.scope = 'ref' AND cv.chunk_id = c.id)`,
        [row.id],
      );
      process.stderr.write(
        `✅ ${label}：${String(row.chapter_count)} → ${String(outcome.chapterCount)} 章，` +
          `分块 ${String(row.chunks)} → ${String(outcome.chunkCount)}，` +
          `写库 ${String(outcome.timings.writeMs)}ms，${String(Date.now() - bookStart)}ms\n`,
      );
      reparsed += 1;

      if (provider !== null) {
        const embedded = await embedRefChunks(sql, {
          refId: row.id,
          provider,
          batchSize: 32,
          concurrency: 4,
          onProgress: (done, total) => {
            const step = Math.max(1, Math.floor(total / 10));
            if (done % step === 0 || done === total) {
              process.stderr.write(`    ${label} 嵌入 ${String(done)}/${String(total)} 块\n`);
            }
          },
        });
        process.stderr.write(
          `    嵌入 ${String(embedded.embedded)}/${String(embedded.chunkCount)} 块，` +
            `清理陈旧向量 ${String(embedded.staleDeleted)}，缺向量 ${String(staleChunks.rows[0]?.n ?? 0)}\n`,
        );
        reembedded += 1;
      }
    } catch (error) {
      failed += 1;
      process.stderr.write(`❌ ${label}：${(error as Error).message}\n`);
    }
  }

  await pool.end();
  process.stderr.write(
    `合计：重解析 ${String(reparsed)} 本，重嵌 ${String(reembedded)} 本，失败 ${String(failed)} 本，` +
      `耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`,
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`ops:reparse-refs 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
