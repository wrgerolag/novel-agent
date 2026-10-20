/**
 * 备份与恢复（FR-17 / 架构 §5.4-2 / §11「升级前自动备份」）。
 *
 * 口径：
 * - 备份格式固定 `pg_dump -Fc`（custom format，可被 pg_restore 选择性恢复）
 * - 备份文件落在 `data/backups/`，命名 `{kind}-{ISO时间戳}.dump`，同时算 sha256（恢复前校验完整性）
 * - **红线**：只允许 dump/restore 本项目库（novel_agent*）；postgres、template0/1、llm_helper、
 *   ashare_fund* 一律拒绝（本机 5432 上跑着用户既有库）。守卫在 storage 层内联一份，避免 storage → ops 的反向依赖。
 * - 恢复用于「升级失败回滚」与「手动从备份恢复」；`clean: true` 时先 DROP 再建（pg_restore --clean）
 */
'use strict';

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 备份类型（与 backups.kind 的 CHECK 一致）。 */
export type BackupKind = 'manual' | 'daily' | 'pre_upgrade' | 'pre_delete';

/** PG 客户端二进制目录（可用 NOVEL_PG_BIN 覆盖；桌面端随包捆绑时也走这里）。 */
export const DEFAULT_PG_BIN_DIR =
  process.env.NOVEL_PG_BIN ?? 'C:/Program Files/PostgreSQL/16/bin';

/** 受保护库（与 ops/lib/db-allowlist 同口径的 storage 侧副本）。 */
const PROTECTED_DATABASES = [/^postgres$/, /^template[01]$/, /^llm_helper$/, /^ashare_fund/];

/** 取连接串里的库名并做红线校验（返回库名）。 */
export function assertBackupableDatabase(databaseUrl: string): string {
  let name: string;
  try {
    name = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
  } catch {
    throw new Error(`无法解析数据库连接串（不打印内容，防口令入日志）`);
  }
  if (name === '') throw new Error('连接串缺少库名');
  if (PROTECTED_DATABASES.some((re) => re.test(name))) {
    throw new Error(`拒绝备份/恢复受保护库 "${name}"：postgres/template*/llm_helper/ashare_fund* 为红线，绝不触碰`);
  }
  if (!/^novel_agent/.test(name)) {
    throw new Error(`拒绝操作非本项目库 "${name}"：备份/恢复只允许 novel_agent*`);
  }
  return name;
}

/** 备份产物。 */
export interface DumpResult {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly kind: BackupKind;
  readonly database: string;
}

/** dump 参数。 */
export interface DumpOptions {
  readonly databaseUrl: string;
  readonly outDir: string;
  readonly kind: BackupKind;
  readonly pgBinDir?: string;
  /** 文件名额外标签（如 pre_upgrade 时的目标版本号）。 */
  readonly label?: string;
}

/** 文件 sha256（流式计算，避免大 dump 读进内存）。 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });
  return hash.digest('hex');
}

/** 备份目录内的文件名（时间戳里的冒号/点替换为下划线，Windows 合法）。 */
export function backupFileName(kind: BackupKind, now: Date = new Date(), label?: string): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const suffix = label === undefined ? '' : `-${label}`;
  return `${kind}-${stamp}${suffix}.dump`;
}

/** 执行备份（pg_dump -Fc）。 */
export async function dumpDatabase(options: DumpOptions): Promise<DumpResult> {
  const database = assertBackupableDatabase(options.databaseUrl);
  const binDir = options.pgBinDir ?? DEFAULT_PG_BIN_DIR;
  await mkdir(options.outDir, { recursive: true });
  const path = join(options.outDir, backupFileName(options.kind, new Date(), options.label));

  await execFileAsync(
    join(binDir, 'pg_dump.exe'),
    ['-Fc', '--no-owner', '--no-privileges', '-f', path, options.databaseUrl],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );

  const info = await stat(path);
  if (info.size === 0) throw new Error(`pg_dump 产出了空文件：${path}`);
  return {
    path,
    sizeBytes: info.size,
    sha256: await sha256File(path),
    kind: options.kind,
    database,
  };
}

/** 恢复参数。 */
export interface RestoreOptions {
  readonly dumpPath: string;
  readonly targetUrl: string;
  readonly pgBinDir?: string;
  /** true = 先 DROP 现有对象（--clean --if-exists），用于「回滚到备份」；false = 恢复到空库。 */
  readonly clean?: boolean;
}

/** 恢复备份（pg_restore）。目标库必须已存在且过红线校验。 */
export async function restoreDump(options: RestoreOptions): Promise<{ database: string }> {
  const database = assertBackupableDatabase(options.targetUrl);
  const binDir = options.pgBinDir ?? DEFAULT_PG_BIN_DIR;
  const args = [
    '--no-owner',
    '--no-privileges',
    '--exit-on-error',
    '-d',
    options.targetUrl,
    ...(options.clean === true ? ['--clean', '--if-exists'] : []),
    options.dumpPath,
  ];
  await execFileAsync(join(binDir, 'pg_restore.exe'), args, {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { database };
}
