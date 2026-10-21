/**
 * 5 万块向量集一键灌入（S1-QA-04 ③ / S1-AI-03 验收①⑤的载体）。
 *
 * 用法：`pnpm fixtures:load --target=test [--blocks=50000]`
 * 纪律：只允许 test 库（会按固定标题删除旧数据集）；索引流程为
 * DROP HNSW → 多值 INSERT → CREATE INDEX CONCURRENTLY，全程计时并断言 ≤180s。
 */
'use strict';

import { Pool } from 'pg';

import { loadConfig } from '@novel/server';
import { MIGRATIONS_DIR, runMigrations } from '@novel/storage';

import { loadFiftyK } from './lib/bench-data';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const target = parseTarget(args, 'test');
  if (target !== 'test') {
    throw new Error('fixtures:load 会重建基准数据集，只允许 --target=test');
  }
  const blocksArg = args.find((arg) => arg.startsWith('--blocks='))?.slice('--blocks='.length);
  const blocks = blocksArg === undefined ? 50_000 : Number.parseInt(blocksArg, 10);
  if (!Number.isInteger(blocks) || blocks < 100 || blocks > 200_000) {
    throw new Error(`--blocks 非法：${String(blocks)}（允许 100–200000）`);
  }

  const config = loadConfig();
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  try {
    await runMigrations(pool, MIGRATIONS_DIR, 'fixtures-load');
    console.log(`开始灌入 ${String(blocks)} 块…`);
    const result = await loadFiftyK(pool, {
      blocks,
      onProgress: (done, total) => {
        if (done % 5_000 === 0 || done === total) console.log(`  ${String(done)}/${String(total)}`);
      },
    });
    console.log(JSON.stringify(result, null, 2));

    const pass = result.chunks === blocks && result.vectors === blocks && result.loadMs <= 180_000;
    console.log(
      `${pass ? 'PASS' : 'FAIL'} 5万块灌入：chunks=${String(result.chunks)} vectors=${String(result.vectors)} load=${String(result.loadMs)}ms（门 ≤180000ms），index=${String(result.indexMs)}ms / ${(result.indexBytes / 1024 / 1024).toFixed(1)}MB`,
    );
    process.exitCode = pass ? 0 : 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
