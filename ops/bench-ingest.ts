/**
 * 性能基准 ②：解析 + 切块 + 嵌入落库（S1-QA-05）。
 *
 * 口径（PRD 2.4 / 任务书 QA-05）：
 * - 50 万字样本：parse ≤90s、chunk ≤90s、embed+insert ≤120s；
 * - 3 本共 120 万字合计 ≤13min（本脚本用 3×50 万字=150 万字，比验收更严）。
 *
 * 数据：`fixtures/refs/ref-a-50w.txt`（QA-04 产出，1.87MB ≈50 万字）。
 * 嵌入：确定性 hash provider（dim=1024）——只证明**工程吞吐**，不代表语义质量；
 * 真实 API 嵌入的时延需在配置 Key 后复测（报告会注明）。
 *
 * 用法：pnpm bench:ingest --target=test
 * 产物：`bench/reports/.bench-ingest.json`
 */
'use strict';

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  asSqlDb,
  createHashEmbeddingProvider,
  embedRefChunks,
  importReferenceBook,
  parseBook,
} from '@novel/ai-engine';
import { loadConfig } from '@novel/server';
import { createRepositories } from '@novel/storage';
import { Pool } from 'pg';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const BOOK = 'fixtures/refs/ref-a-50w.txt';
const WORK_TITLE = '__bench_ingest__';
const COPIES = 3;

export interface IngestBookResult {
  readonly index: number;
  readonly words: number;
  readonly chunks: number;
  readonly parseMs: number;
  readonly chunkMs: number;
  readonly embedInsertMs: number;
  readonly embedMs: number;
  readonly writeMs: number;
}

async function main(): Promise<void> {
  const target = parseTarget(process.argv.slice(2), 'test');
  if (target !== 'test') throw new Error('bench:ingest 会写库并清理，只允许 --target=test');

  const config = loadConfig();
  const filePath = resolve(BOOK);
  const stat = await readFile(filePath);
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  const provider = createHashEmbeddingProvider();
  const results: IngestBookResult[] = [];
  const workIds: string[] = [];

  try {
    // 基准脚本不改 schema：测试库由 pnpm test:env-up / 测试自行迁移。
    const ledger = await pool
      .query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`)
      .catch(() => null);
    if (ledger === null || (ledger.rows[0]?.n ?? 0) === 0) {
      throw new Error('测试库未迁移：先执行 pnpm test:env-up（或 pnpm test 一次）');
    }
    const repos = createRepositories(pool, { dataDir: config.dataDir });
    await pool.query(`DELETE FROM works WHERE title LIKE $1`, [`${WORK_TITLE}%`]);

    for (let index = 1; index <= COPIES; index += 1) {
      const work = await repos.works.create({ title: `${WORK_TITLE}${String(index)}` });
      workIds.push(work.id);

      const startedParse = Date.now();
      const parsed = await parseBook({ bytes: new Uint8Array(stat), filePath });
      const parseMs = Date.now() - startedParse;

      const imported = await importReferenceBook(
        { refs: repos.refs, uow: repos.uow },
        { workId: work.id, filePath, title: `bench-${String(index)}` },
      );
      if (!imported.ok) throw new Error(`导入失败：${imported.code} ${imported.message}`);

      const embedded = await embedRefChunks(asSqlDb(pool), {
        refId: imported.refId,
        provider,
        batchSize: 32,
        concurrency: 4,
      });

      results.push({
        index,
        words: parsed.wordCount,
        chunks: embedded.chunkCount,
        parseMs: parsed.timings.extractMs + parsed.timings.chapterMs,
        chunkMs: parsed.timings.chunkMs,
        embedInsertMs: embedded.embedMs + embedded.writeMs,
        embedMs: embedded.embedMs,
        writeMs: embedded.writeMs,
      });
      process.stdout.write(
        `第 ${String(index)} 本：${String(parsed.wordCount)} 字 / ${String(embedded.chunkCount)} 块 · parse ${String(parseMs)}ms（分段 ${String(parsed.timings.extractMs + parsed.timings.chapterMs)}ms）· chunk ${String(parsed.timings.chunkMs)}ms · embed ${String(embedded.embedMs)}ms + write ${String(embedded.writeMs)}ms\n`,
      );
    }

    const totalWords = results.reduce((sum, item) => sum + item.words, 0);
    const totalMs = results.reduce((sum, item) => sum + item.parseMs + item.chunkMs + item.embedInsertMs, 0);
    const payload = {
      generatedAt: new Date().toISOString(),
      target,
      copies: COPIES,
      totalWords,
      totalMs,
      books: results,
    };
    await mkdir(resolve('bench/reports'), { recursive: true });
    await writeFile(resolve('bench/reports/.bench-ingest.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

    process.stdout.write(
      `合计：${String(totalWords)} 字，三阶段总耗时 ${String(totalMs)}ms（≈${(totalMs / 60_000).toFixed(2)}min）\n`,
    );
  } finally {
    if (workIds.length > 0) {
      await pool
        .query('DELETE FROM works WHERE id = ANY($1::uuid[])', [workIds])
        .catch(() => undefined);
    }
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
