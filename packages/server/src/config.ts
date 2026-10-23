/**
 * 应用配置（§11 启动序第 1 步）。
 *
 * 口径（任务分解 §11.2 / .env.example 的 13 键）：
 * - 模型 API Key **不入 .env**（v1.5：走 KeyVault，本文件不涉及）
 * - .env 从当前目录逐级向上查找（pnpm dev 的 cwd 是 packages/server，
 *   仓库根才有 .env）；已存在的 process.env 优先（E2E 的 NOVEL_FAKE_MODEL=1 等）
 */
'use strict';

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** 必填键（缺失即拒绝启动，错误信息一次列全）。 */
export const REQUIRED_KEYS = [
  'NOVEL_PORT',
  'NOVEL_DATA_DIR',
  'NOVEL_LOG_LEVEL',
  'NOVEL_STORAGE_MODE',
  'DATABASE_URL',
  'DATABASE_URL_TEST',
  'DATABASE_URL_E2E',
  'REDIS_URL',
  'TEST_REDIS_URL',
  'E2E_REDIS_URL',
  'NOVEL_SYNC_MODE',
] as const;

export type SyncMode = 'on' | 'off' | 'auto';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly logLevel: LogLevel;
  readonly storageMode: 'pg';
  readonly databaseUrl: string;
  readonly databaseUrlTest: string;
  readonly databaseUrlE2e: string;
  readonly redisUrl: string;
  readonly testRedisUrl: string;
  readonly e2eRedisUrl: string;
  readonly syncMode: SyncMode;
  readonly testProbe: boolean;
  readonly fakeModel: boolean;
  /** 仓库根（含 pnpm-workspace.yaml 的目录）。 */
  readonly repoRoot: string;
  /** 应用版本（仓库根 package.json 的 version）。 */
  readonly version: string;
  /** .env 来源路径（找不到为 null）。 */
  readonly envFile: string | null;
  /** 桌面版 UI 静态目录（NOVEL_UI_DIR）；Web 版为 null，由 vite 独立服务。 */
  readonly uiDir: string | null;
  /** 迁移文件目录（NOVEL_MIGRATIONS_DIR）；桌面版指向随包副本，Web 版为 null 走仓库路径。 */
  readonly migrationsDir: string | null;
  /**
   * 平台托管 Key（S2-API-02）：`provider → key`，`'*'` 为通用兜底。
   * 来源：`NOVEL_PLATFORM_KEY`（通用）与 `NOVEL_PLATFORM_KEY_<PROVIDER>`（覆盖）。
   * **只在服务端内存中使用，绝不出现在任何响应**。
   */
  readonly platformKeys: Readonly<Record<string, string>>;
}

export class ConfigError extends Error {
  constructor(readonly missingKeys: readonly string[]) {
    super(`配置缺失或非法：${missingKeys.join(', ')}（请参照 .env.example 配置 .env）`);
    this.name = 'ConfigError';
  }
}

/** 极简 .env 解析（KEY=VALUE、# 注释、成对引号；不展开变量）。 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/** 从起点逐级向上找 .env。 */
export function findEnvFile(startDir: string): string | null {
  let dir = resolve(startDir);
  while (true) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 找仓库根（含 pnpm-workspace.yaml 的目录）。 */
export function findRepoRoot(startDir: string): string {
  let dir = resolve(startDir);
  while (true) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(startDir);
    dir = parent;
  }
}

function readVersion(repoRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 解析平台托管 Key（NOVEL_PLATFORM_KEY / NOVEL_PLATFORM_KEY_<PROVIDER>）。 */
export function readPlatformKeys(env: Record<string, string | undefined>): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.trim() === '') continue;
    if (name === 'NOVEL_PLATFORM_KEY') {
      keys['*'] = value.trim();
      continue;
    }
    const match = /^NOVEL_PLATFORM_KEY_([A-Z0-9_]+)$/u.exec(name);
    if (match !== null) keys[match[1]!.toLowerCase().replace(/_/gu, '-')] = value.trim();
  }
  return keys;
}

function toBool(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/**
 * 加载配置（先 .env 后 process.env 覆盖；校验必填键）。
 * @param env 环境变量源（默认 process.env，测试可注入）
 * @param startDir 查找 .env / 仓库根的起点（默认 cwd）
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  startDir: string = process.cwd(),
): AppConfig {
  const merged: Record<string, string | undefined> = {};
  const envFile = findEnvFile(startDir);
  if (envFile !== null) {
    Object.assign(merged, parseDotEnv(readFileSync(envFile, 'utf8')));
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) merged[key] = value; // 真实环境变量优先
  }

  const missing = REQUIRED_KEYS.filter((key) => {
    const value = merged[key];
    return value === undefined || value.trim() === '';
  });
  if (missing.length > 0) {
    throw new ConfigError(missing);
  }

  const repoRoot = findRepoRoot(startDir);
  const port = Number(merged.NOVEL_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError([`NOVEL_PORT（当前值 ${String(merged.NOVEL_PORT)} 不是合法端口）`]);
  }
  const syncMode = (merged.NOVEL_SYNC_MODE ?? 'auto') as SyncMode;
  if (!['on', 'off', 'auto'].includes(syncMode)) {
    throw new ConfigError([`NOVEL_SYNC_MODE（当前值 ${syncMode}，须为 on/off/auto）`]);
  }
  const logLevel = (merged.NOVEL_LOG_LEVEL ?? 'info') as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    throw new ConfigError([`NOVEL_LOG_LEVEL（当前值 ${logLevel}）`]);
  }
  const storageMode = (merged.NOVEL_STORAGE_MODE ?? 'pg') as AppConfig['storageMode'];
  if (storageMode !== 'pg') {
    throw new ConfigError([`NOVEL_STORAGE_MODE（当前值 ${storageMode}，本期仅支持 pg）`]);
  }

  return {
    host: merged.NOVEL_HOST ?? '127.0.0.1',
    port,
    dataDir: resolve(repoRoot, merged.NOVEL_DATA_DIR ?? './data'),
    logLevel,
    storageMode,
    databaseUrl: merged.DATABASE_URL as string,
    databaseUrlTest: merged.DATABASE_URL_TEST as string,
    databaseUrlE2e: merged.DATABASE_URL_E2E as string,
    redisUrl: merged.REDIS_URL as string,
    testRedisUrl: merged.TEST_REDIS_URL as string,
    e2eRedisUrl: merged.E2E_REDIS_URL as string,
    syncMode,
    testProbe: toBool(merged.NOVEL_TEST_PROBE),
    fakeModel: toBool(merged.NOVEL_FAKE_MODEL),
    repoRoot,
    version: readVersion(repoRoot),
    envFile,
    uiDir:
      merged.NOVEL_UI_DIR === undefined || merged.NOVEL_UI_DIR === ''
        ? null
        : resolve(repoRoot, merged.NOVEL_UI_DIR),
    migrationsDir:
      merged.NOVEL_MIGRATIONS_DIR === undefined || merged.NOVEL_MIGRATIONS_DIR === ''
        ? null
        : resolve(repoRoot, merged.NOVEL_MIGRATIONS_DIR),
    platformKeys: readPlatformKeys(merged),
  };
}
