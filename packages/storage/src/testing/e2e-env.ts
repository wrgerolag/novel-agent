/**
 * E2E 环境解析（S1-QA-01 ⑥）：Playwright 的 server 必须连 novel_agent_e2e
 * 与 Redis index 14，绝不能读 .env 里的 DATABASE_URL/REDIS_URL（那是 5432/6379 用户实例）。
 *
 * 纯函数 + 显式 env/envFile 入参，便于在没有 Playwright 依赖时单测。
 */
'use strict';

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertSafeTestDatabaseUrl,
  assertSafeTestRedisUrl,
  TestEnvironmentGuardError,
} from './test-env-guard';

export interface E2eEnv {
  readonly databaseUrl: string;
  readonly redisUrl: string;
}

function findEnvFile(startDir: string): string | null {
  let dir = startDir;
  while (true) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readEnvFileValue(file: string, key: string): string | undefined {
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === key) return trimmed.slice(eq + 1).trim();
  }
  return undefined;
}

/** 解析并校验 E2E 目标（只做 URL 校验，不建立连接）。 */
export function resolveE2eEnv(
  env: NodeJS.ProcessEnv = process.env,
  envFile?: string | null,
): E2eEnv {
  const file = envFile === undefined ? findEnvFile(process.cwd()) : envFile;
  const read = (key: string): string => {
    const fromEnv = env[key];
    if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv.trim();
    const fromFile = file === null ? undefined : readEnvFileValue(file, key);
    if (fromFile !== undefined && fromFile.trim() !== '') return fromFile.trim();
    throw new TestEnvironmentGuardError(
      `E2E 配置缺少 ${key}（先按 .env.example 配置，并跑 pnpm test:env-up）`,
    );
  };

  const databaseUrl = read('DATABASE_URL_E2E');
  const redisUrl = read('E2E_REDIS_URL');
  assertSafeTestDatabaseUrl(databaseUrl, env);
  const dbName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/u, ''));
  if (dbName !== 'novel_agent_e2e') {
    throw new TestEnvironmentGuardError(
      `E2E 必须使用 novel_agent_e2e（收到 ${dbName}；integrated test 库会与 E2E 互相清空）`,
    );
  }
  assertSafeTestRedisUrl(redisUrl, 'e2e');
  return { databaseUrl, redisUrl };
}
