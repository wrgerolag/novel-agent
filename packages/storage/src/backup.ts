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
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { createReadStream, createWriteStream, openSync, readSync, closeSync, statSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { Client } from 'pg';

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
  /** 可选加密（AES-256-GCM + scrypt）；true 时必须给 passphrase。 */
  readonly encrypt?: boolean;
  readonly passphrase?: string;
}

const ENC_MAGIC = Buffer.from('NVL1', 'utf8');
const ENC_SALT_BYTES = 16;
const ENC_IV_BYTES = 12;
const ENC_TAG_BYTES = 16;
const ENC_HEADER_BYTES = ENC_MAGIC.length + ENC_SALT_BYTES + ENC_IV_BYTES;

function keyOf(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32);
}

/** 流式加密：NVL1 | salt(16) | iv(12) | ciphertext | tag(16)。 */
export async function encryptFile(sourcePath: string, destPath: string, passphrase: string): Promise<void> {
  if (passphrase.trim() === '') throw new Error('加密备份必须提供非空口令');
  const salt = randomBytes(ENC_SALT_BYTES);
  const iv = randomBytes(ENC_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyOf(passphrase, salt), iv);
  const handle = await open(destPath, 'w');
  try {
    await handle.write(Buffer.concat([ENC_MAGIC, salt, iv]));
  } finally {
    await handle.close();
  }
  const out = createWriteStream(destPath, { flags: 'a' });
  await pipeline(createReadStream(sourcePath), cipher, out);
  await appendFile(destPath, cipher.getAuthTag());
}

/** 流式解密；口令错误 / 文件损坏 → 抛错并删除半成品。 */
export async function decryptFile(sourcePath: string, destPath: string, passphrase: string): Promise<void> {
  const size = statSync(sourcePath).size;
  if (size < ENC_HEADER_BYTES + ENC_TAG_BYTES) throw new Error('加密备份文件损坏（长度不足）');
  const header = Buffer.alloc(ENC_HEADER_BYTES);
  const fd = openSync(sourcePath, 'r');
  try {
    readSync(fd, header, 0, ENC_HEADER_BYTES, 0);
  } finally {
    closeSync(fd);
  }
  if (!header.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
    throw new Error('不是本应用的加密备份（magic 不符）');
  }
  const salt = header.subarray(ENC_MAGIC.length, ENC_MAGIC.length + ENC_SALT_BYTES);
  const iv = header.subarray(ENC_MAGIC.length + ENC_SALT_BYTES, ENC_HEADER_BYTES);
  const tag = Buffer.alloc(ENC_TAG_BYTES);
  const tagFd = openSync(sourcePath, 'r');
  try {
    readSync(tagFd, tag, 0, ENC_TAG_BYTES, size - ENC_TAG_BYTES);
  } finally {
    closeSync(tagFd);
  }
  const decipher = createDecipheriv('aes-256-gcm', keyOf(passphrase, salt), iv);
  decipher.setAuthTag(tag);
  try {
    await pipeline(
      createReadStream(sourcePath, { start: ENC_HEADER_BYTES, end: size - ENC_TAG_BYTES - 1 }),
      decipher,
      createWriteStream(destPath),
    );
  } catch (error) {
    await rm(destPath, { force: true });
    throw new Error('解密失败：口令错误或备份文件被篡改');
  }
}

/** 踢掉目标库上的其他连接（必须在目标库内执行 `datname = current_database()`）。 */
export async function terminateDatabaseConnections(databaseUrl: string): Promise<number> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const result = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         SELECT pg_terminate_backend(pid)
           FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
       ) killed`,
    );
    return result.rows[0]?.n ?? 0;
  } finally {
    await client.end().catch(() => undefined);
  }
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

  if (options.encrypt === true) {
    const passphrase = options.passphrase ?? '';
    if (passphrase.trim() === '') throw new Error('加密备份必须提供非空口令');
    const encPath = `${path}.enc`;
    await encryptFile(path, encPath, passphrase);
    await rm(path, { force: true });
    const encInfo = await stat(encPath);
    return {
      path: encPath,
      sizeBytes: encInfo.size,
      sha256: await sha256File(encPath),
      kind: options.kind,
      database,
    };
  }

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
  /** 加密备份口令（.dump.enc）。解密后的临时明文在恢复后删除。 */
  readonly passphrase?: string;
  /** 恢复前踢掉目标库活动连接（默认 true）；否则 --clean 可能因锁等待失败（EX-25）。 */
  readonly terminateConnections?: boolean;
}

/** 恢复备份（pg_restore）。目标库必须已存在且过红线校验。 */
export async function restoreDump(options: RestoreOptions): Promise<{ database: string; terminated: number }> {
  const database = assertBackupableDatabase(options.targetUrl);
  const binDir = options.pgBinDir ?? DEFAULT_PG_BIN_DIR;

  const terminated =
    options.terminateConnections === false ? 0 : await terminateDatabaseConnections(options.targetUrl);

  const encrypted = options.dumpPath.endsWith('.enc');
  let dumpPath = options.dumpPath;
  let tmpDir: string | null = null;
  if (encrypted) {
    if (options.passphrase === undefined || options.passphrase === '') {
      throw new Error('解密失败：加密备份恢复必须提供口令');
    }
    tmpDir = await mkdtemp(join(tmpdir(), 'novel-restore-'));
    dumpPath = join(tmpDir, 'restore.dump');
    try {
      await decryptFile(options.dumpPath, dumpPath, options.passphrase);
    } catch (error) {
      await rm(tmpDir, { recursive: true, force: true });
      throw error;
    }
  }

  const args = [
    '--no-owner',
    '--no-privileges',
    '--exit-on-error',
    '-d',
    options.targetUrl,
    ...(options.clean === true ? ['--clean', '--if-exists'] : []),
    dumpPath,
  ];
  try {
    await execFileAsync(join(binDir, 'pg_restore.exe'), args, {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
  } finally {
    if (tmpDir !== null) await rm(tmpDir, { recursive: true, force: true });
  }
  return { database, terminated };
}

/**
 * ── 恢复演练（S-11）────────────────────────────────────────────────────
 *
 * 演练的要求是「在不触碰正式库的前提下给出可用/不可用结论」。做法：把备份恢复到一个
 * 一次性的 `novel_agent_drill_*` 库，跑核心断言，然后删掉这个库。
 *
 * 三个函数都只做一件小事，编排（建库 → 恢复 → 校验 → 删库）留在 server 的备份运行时里：
 * 这样「什么时候演练、失败怎么提示」是产品决定，而「怎么开库、怎么删库」是 DB 细节。
 */

/** 演练库名（时间戳后缀，便于残留时人工识别）。 */
export function drillDatabaseName(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:TZ.]/gu, '').slice(0, 14);
  return `novel_agent_drill_${stamp}`;
}

/** 把 `databaseUrl` 的库名换成 `name`（其余参数原样保留，包括 host/port/口令）。 */
export function withDatabaseName(databaseUrl: string, name: string): string {
  assertBackupableDatabase(`${databaseUrl}`.replace(/\/[^/?]+(\?|$)/u, `/${name}$1`));
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

/** 建一个空库（从 `databaseUrl` 所在的实例上建，不能在事务里执行）。 */
export async function createDatabaseFrom(databaseUrl: string, name: string): Promise<void> {
  assertBackupableDatabase(withDatabaseName(databaseUrl, name));
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // 库名来自我们自己生成的时间戳，仍按标识符转义，避免拼串
    await client.query(`CREATE DATABASE "${name.replace(/"/gu, '""')}"`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** 删演练库（先踢连接，库不存在也算成功）。 */
export async function dropDatabaseFrom(databaseUrl: string, name: string): Promise<void> {
  assertBackupableDatabase(withDatabaseName(databaseUrl, name));
  const drillUrl = withDatabaseName(databaseUrl, name);
  await terminateDatabaseConnections(drillUrl).catch(() => 0);
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${name.replace(/"/gu, '""')}"`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export interface DrillInspection {
  /** public 下 BASE TABLE 的数量。 */
  readonly tables: number;
  /** 期望值与实际值是否一致。 */
  readonly tableCountMatches: boolean;
  /** 缺失的核心表（空数组 = 都在）。 */
  readonly missingTables: readonly string[];
  /** 抽样读到的工作数（能查到数就说明数据真的进来了，不只是 schema 在）。 */
  readonly works: number;
  readonly chapters: number;
}

/**
 * 检查演练库：表数、核心表、以及两张主表能不能读出数。
 *
 * 只读，不写。核心表清单由调用方给（storage 不替产品决定「什么算核心」）。
 */
export async function inspectDrillDatabase(input: {
  readonly drillUrl: string;
  readonly expectedTables: number;
  readonly requiredTables: readonly string[];
}): Promise<DrillInspection> {
  assertBackupableDatabase(input.drillUrl);
  const client = new Client({ connectionString: input.drillUrl });
  await client.connect();
  try {
    const tables = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const present = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const names = new Set(present.rows.map((row) => row.table_name));
    const missingTables = input.requiredTables.filter((table) => !names.has(table));
    const countOf = async (table: string): Promise<number> => {
      // 表可能不存在（missingTables 已经报过），这里只做抽样，失败按 0
      if (!names.has(table)) return 0;
      const result = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      return result.rows[0]?.n ?? 0;
    };
    const actual = tables.rows[0]?.n ?? 0;
    return {
      tables: actual,
      tableCountMatches: actual === input.expectedTables,
      missingTables,
      works: await countOf('works'),
      chapters: await countOf('chapters'),
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}
