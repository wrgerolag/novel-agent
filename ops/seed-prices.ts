/**
 * 价目表初始化（S2-API-02；FR-13.5「手工录入」的脚本入口）。
 *
 * **重要**：下面的单价按 **2026-10-29 各厂商官方定价页**核对（智谱 docs.bigmodel.cn、
 * 阿里云百炼 model-pricing、DeepSeek api-docs、硅基流动）。厂商调价频繁，
 * 每次真实试运行前重新核对一遍，再用 `PUT /models/prices` 或本脚本更新。
 * `effective_from` 固定为脚本内的日期，重复执行是幂等 upsert（同一模型同一生效时间）。
 *
 * 两个口径限制（不是遗漏，是表结构决定的）：
 * 1. `price_table` 一个模型只有一个单价，**不支持阶梯**。阶梯计价模型（qwen3.7-flash/plus）
 *    按「本项目实际请求落在哪一档」取值：主笔单章 ~15K token、巡检单次 ~18K token，
 *    都在最低档；一旦把全书正文塞进单次请求（>32K/>256K）单价会跳档，账面于是**低估**成本。
 * 2. 价目按 `model_name` 精确匹配（大小写、连字符都算），填错不报错、只是成本恒为 0。
 *    模型名以厂商 API 的 `model` 字段为准：智谱是小写 `glm-5.3`，阿里是 `qwen3.7-flash`。
 *
 * 用法：`pnpm prices:seed --target=test`（默认 test；dev 需显式 `--target=dev`）
 */
'use strict';

import { loadConfig } from '@novel/server';
import { createRepositories, MIGRATIONS_DIR, runMigrations } from '@novel/storage';
import { Pool } from 'pg';

import { parseTarget, resolveTargetUrl, targetDatabaseName } from './lib/db-target';

/** DeepSeek 峰谷：工作日 9–12、14–18 单价翻倍（官方页明示，其余时段为闲时价）。 */
const DEEPSEEK_PEAK_WINDOWS = [
  { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00', multiplier: 2 },
  { days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00', multiplier: 2 },
] as const;

/** 参考价（微元 / 每百万 token；1 元 = 1,000,000 微元）。 */
const REFERENCE_PRICES = [
  {
    // 官方在售档：输入未命中 1 / 命中 0.02 / 输出 4（高峰 ×2）；1M 上下文
    modelName: 'deepseek-flash',
    inputPer1mMicro: 1_000_000n,
    outputPer1mMicro: 4_000_000n,
    cacheHitInputPer1mMicro: 20_000n,
    peakMultiplier: 2,
    windows: DEEPSEEK_PEAK_WINDOWS,
  },
  {
    // 官方在售档：输入未命中 4.5 / 命中 0.15 / 输出 13.5（高峰 ×2）；替代已下架的 deepseek-chat
    modelName: 'deepseek-v4-pro',
    inputPer1mMicro: 4_500_000n,
    outputPer1mMicro: 13_500_000n,
    cacheHitInputPer1mMicro: 150_000n,
    peakMultiplier: 2,
    windows: DEEPSEEK_PEAK_WINDOWS,
  },
  {
    // 记忆官/全书巡检默认：平档，无上下文缓存（file-id 上传免费，但每次调用全文计入输入）
    modelName: 'qwen-long',
    inputPer1mMicro: 500_000n,
    outputPer1mMicro: 2_000_000n,
    cacheHitInputPer1mMicro: null,
    peakMultiplier: 1,
    windows: [],
  },
  {
    // 巡检官/主笔兜底首选：最低档（输入 ≤32K）；跳档见文件头限制 1
    modelName: 'qwen3.7-flash',
    inputPer1mMicro: 200_000n,
    outputPer1mMicro: 800_000n,
    cacheHitInputPer1mMicro: 40_000n,
    peakMultiplier: 1,
    windows: [],
  },
  {
    // 主笔备档：最低档（输入 ≤256K）为 2/8，256K 以上跳到 6/24。命中价官方页未单列 → 留空不猜
    modelName: 'qwen3.7-plus',
    inputPer1mMicro: 2_000_000n,
    outputPer1mMicro: 8_000_000n,
    cacheHitInputPer1mMicro: null,
    peakMultiplier: 1,
    windows: [],
  },
  {
    // 主笔主选（文笔档）：输入 8 / 缓存命中 2 / 输出 28，1M 上下文；智谱另有缓存存储费
    modelName: 'glm-5.3',
    inputPer1mMicro: 8_000_000n,
    outputPer1mMicro: 28_000_000n,
    cacheHitInputPer1mMicro: 2_000_000n,
    peakMultiplier: 1,
    windows: [],
  },
  {
    // 巡检官默认：主笔的 1/10 价，1M 上下文 + 原生 JSON 训练，输出量小所以绝对额极低
    modelName: 'glm-5.3-flash',
    inputPer1mMicro: 800_000n,
    outputPer1mMicro: 2_800_000n,
    cacheHitInputPer1mMicro: 230_000n,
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
