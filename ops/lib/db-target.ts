/**
 * ops 脚本的「目标库」解析（S1-DATA-01）。
 *
 * 纪律：库名只允许 dev / test / e2e 三档，映射到 MANAGED_DATABASES 的三个库；
 * 想连别的库得改白名单，而不是在命令行随手写连接串。
 */
'use strict';

import type { AppConfig } from '@novel/server';
import { assertManagedDatabase, type ManagedDatabase } from './db-allowlist';

export type DbTarget = 'dev' | 'test' | 'e2e';

const TARGET_TO_DB: Readonly<Record<DbTarget, ManagedDatabase>> = {
  dev: 'novel_agent',
  test: 'novel_agent_test',
  e2e: 'novel_agent_e2e',
};

/** 解析 `--target=test` 形式（默认 dev）。 */
export function parseTarget(argv: readonly string[], fallback: DbTarget = 'dev'): DbTarget {
  const flag = argv.find((arg) => arg.startsWith('--target='));
  if (flag === undefined) return fallback;
  const value = flag.slice('--target='.length);
  if (value !== 'dev' && value !== 'test' && value !== 'e2e') {
    throw new Error(`--target 只允许 dev/test/e2e（收到 ${value}）`);
  }
  return value;
}

/** 取目标库连接串（先过白名单，再返回）。 */
export function resolveTargetUrl(config: AppConfig, target: DbTarget): string {
  const dbName = TARGET_TO_DB[target];
  assertManagedDatabase(dbName);
  if (target === 'test') return config.databaseUrlTest;
  if (target === 'e2e') return config.databaseUrlE2e;
  return config.databaseUrl;
}

/** 目标库名（用于日志与断言）。 */
export function targetDatabaseName(target: DbTarget): ManagedDatabase {
  return TARGET_TO_DB[target];
}
