/**
 * 价目表初始化（S2-API-02；FR-13.5「手工录入」的脚本入口）。
 *
 * **重要**：下面的单价是 2026-10 检索到的**参考值**，模型厂商调价频繁——
 * 上线/真实试运行前必须按官方定价页逐条核对，再用 `PUT /models/prices` 或本脚本更新。
 * `effective_from` 固定为脚本内的日期，重复执行是幂等 upsert（同一模型同一生效时间）。
 *
 * 用法：`pnpm prices:seed --target=test`（默认 test；dev 需显式 `--target=dev`）
 */
'use strict';

import { loadConfig } from '@novel/server';
import { createRepositories, MIGRATIONS_DIR, runMigrations } from '@novel/storage';
import { Pool } from 'pg';

import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

/** 参考价（微元 / 每百万 token；1 元 = 1,000,000 微元）。 */
const REFERENCE_PRICES = [
  {
    modelName: 'deepseek-chat',
    inputPer1mMicro: 2_000_000n, // 2.00 元 / 百万输入
    outputPer1mMicro: 8_000_000n, // 8.00 元 / 百万输出
    cacheHitInputPer1mMicro: 500_000n, // 0.50 元 / 百万（缓存命中）
    peakMultiplier: 2,
    windows: [
      { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00', multiplier: 2 },
      { days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00', multiplier: 2 },
      { start: '00:30', end: '08:30', multiplier: 0.5 },
    ],
  },
  {
    modelName: 'deepseek-flash',
    inputPer1mMicro: 500_000n,
    outputPer1mMicro: 2_000_000n,
    cacheHitInputPer1mMicro: 100_000n,
    peakMultiplier: 2,
    windows: [
      { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00', multiplier: 2 },
      { days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00', multiplier: 2 },
      { start: '00:30', end: '08:30', multiplier: 0.5 },
    ],
  },
  {
    modelName: 'qwen-long',
    inputPer1mMicro: 500_000n,
    outputPer1mMicro: 2_000_000n,
    cacheHitInputPer1mMicro: null,
    peakMultiplier: 1,
    windows: [],
  },
  {
    modelName: 'text-embedding-v3',
    inputPer1mMicro: 500_000n,
    outputPer1mMicro: 0n,
    cacheHitInputPer1mMicro: null,
    peakMultiplier: 1,
    windows: [],
  },
] as const;

const EFFECTIVE_FROM = new Date('2026-01-01T00:00:00+08:00');

async function main(): Promise<void> {
  const target = parseTarget(process.argv.slice(2), 'test');
  const config = loadConfig();
  const url = resolveTargetUrl(config, target);
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    await runMigrations(pool, MIGRATIONS_DIR, 'seed-prices');
    const repos = createRepositories(pool, { dataDir: config.dataDir });
    for (const price of REFERENCE_PRICES) {
      await repos.prices.upsert({ ...price, effectiveFrom: EFFECTIVE_FROM });
      process.stdout.write(
        `已写入 ${price.modelName}：输入 ${(Number(price.inputPer1mMicro) / 1e6).toFixed(2)} 元/百万，输出 ${(Number(price.outputPer1mMicro) / 1e6).toFixed(2)} 元/百万\n`,
      );
    }
    process.stdout.write(
      `\n完成：${targetDatabaseName(target)}（${String(REFERENCE_PRICES.length)} 条）。参考价必须按官方定价页核对后再用于真实成本统计。\n`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
