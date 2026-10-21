/**
 * POC-01 标注集生成（S1-QA-04 ⑦ / S1-AI-03 验收④）。
 *
 * 用法：`pnpm fixtures:bench --target=test`
 * 产出：`fixtures/bench/poc-queries.json`（50 条 query + 分档标签 + 金标准块数）。
 * 金标准由语料直接计算（包含该字符串的块），不调用检索实现。
 */
'use strict';

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Pool } from 'pg';

import { loadConfig } from '@novel/server';
import { MIGRATIONS_DIR, runMigrations } from '@novel/storage';

import {
  loadPocBook,
  makeRepos,
  POC_QUERY_FILE,
  pocQueryFilePayload,
  selectPocQueries,
} from './lib/bench-data';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const target = parseTarget(args, 'test');
  if (target !== 'test') throw new Error('fixtures:bench 会重建 POC 作品，只允许 --target=test');

  const config = loadConfig();
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  try {
    await runMigrations(pool, MIGRATIONS_DIR, 'fixtures-bench');
    const repos = makeRepos(pool);
    const poc = await loadPocBook(pool, repos);
    const set = await selectPocQueries(pool, poc.refId);

    const file = resolve(POC_QUERY_FILE);
    await mkdir(resolve('fixtures/bench'), { recursive: true });
    await writeFile(file, pocQueryFilePayload(poc, set), 'utf8');

    console.log(
      `POC 书：${String(poc.words)} 字 / ${String(poc.chapters)} 章 / ${String(poc.chunks)} 块；导入 ${String(poc.importMs)}ms，嵌入+落库 ${String(poc.embedMs)}ms`,
    );
    for (const tier of ['2-common', '2-rare', '3+'] as const) {
      const queries = set.queries.filter((query) => query.tier === tier);
      console.log(
        `${tier}: ${String(queries.length)} 条 — ${queries
          .slice(0, 6)
          .map((query) => `${query.query}(${String(query.goldChunks)}块)`)
          .join('、')}`,
      );
    }
    console.log(`写入 ${POC_QUERY_FILE}（50 条）`);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
