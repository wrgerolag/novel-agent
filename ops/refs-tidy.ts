/**
 * ops/refs-tidy —— 把库里的参考书文件改成「书名-<内容哈希前8位>.<扩展名>」。
 *
 * 为什么要跑：书本来就复制在本项目的数据目录里（`<数据目录>/refs/library/`），
 * 但当初落盘的文件名是 `randomUUID()`，74 本 58 MB 的书在资源管理器里是一堆
 * `803760d5-2672-4ced-….txt`，谁也不长得谁——作者只能去查库才知道哪本是《坠落女王》。
 * 这个脚本把文件名与 `refs.file_path` 一起改成认得出的样子，不动内容、不动解析产物、不动向量。
 *
 * 口径：
 * - **默认 dry-run 只出计划**；要真改名必须显式带 `--apply`；
 * - 改名前后校 sha256 与字节数，对不上就退回原名并计入 failed；
 * - 目标名已被占用、或两本书清洗后想要同一个名字 → 都不动，列出来给人看；
 * - 幂等：再跑一次全部落在「已是可读名」，一行不动；
 * - 只改 `refs.file_path` 与磁盘文件名：`ref_chapters`/`ref_chunks`/`chunk_vec` 按 ref_id 关联，
 *   不受影响，也不需要重解析（重解析是 ops:reparse-refs 的事）。
 *
 * 用法：
 *   pnpm ops:refs-tidy [--target=dev]            # 看计划
 *   pnpm ops:refs-tidy --target=dev --apply      # 真改
 *
 * 退出码：0 成功（含「无事可做」）；1 有 failed 或缺文件。
 */
'use strict';

import { createAuthoringStore, createPgPool } from '@novel/storage';
import { loadConfig, tidyRefFiles } from '@novel/server';
import { basename } from 'node:path';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

function flagOn(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const store = createAuthoringStore(pool);
  const apply = flagOn(argv, 'apply');

  const report = await tidyRefFiles(store, { apply });
  const mode = apply ? '已改名' : '试运行（未动文件，加 --apply 才真改）';
  console.log(`数据目录：${config.dataDir}`);
  console.log(`${mode}：改名 ${String(report.renames.length)} 本 · 已是可读名 ${String(report.alreadyTidy.length)} 本 · 冲突 ${String(report.conflicts.length)} 本 · 缺文件 ${String(report.missing.length)} 本 · 失败 ${String(report.failed.length)} 本`);
  for (const item of report.renames) {
    console.log(`  ${basename(item.from)}  →  ${basename(item.to)}`);
  }
  for (const item of report.conflicts) {
    console.log(`  冲突 ${item.id.slice(0, 8)}：${item.reason}（${basename(item.to)}）`);
  }
  for (const item of report.missing) {
    console.log(`  缺文件 ${item.id.slice(0, 8)}：${item.path}`);
  }
  for (const item of report.failed) {
    console.log(`  失败 ${item.id.slice(0, 8)}：${item.reason}`);
  }
  if (report.conflicts.length > 0) {
    console.log('  冲突的书保持原名不动：两本要同一个名字时，猜哪本对都可能在骗人。');
  }
  await pool.end();
  if (report.failed.length > 0 || report.missing.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`ops:refs-tidy 失败：${(error as Error).message}`);
  process.exitCode = 1;
});
