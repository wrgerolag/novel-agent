/**
 * ops/import-ref-library —— 把本地小说目录批量导入「共享参考书池」。
 *
 * 为什么不是直接调 POST /works/:id/refs：
 * - 参考书是库级资产（`refs` 无 work_id、file_hash 全库唯一），作品最多挂 10 本；
 * - 本脚本按内容哈希去重、把文件复制进 `data/refs/library/`、解析切章，
 *   只把前 N 本挂到指定作品，其余仍留在素材池（可用 `--attach=0` 全部不挂）。
 *
 * 用法：
 *   pnpm tsx ops/import-ref-library.ts --work-id=<uuid> \
 *     --dir=D:/番茄 --dir=D:/小说/写作/参考 --dir=D:/code/SF/novel-downloader/downloads \
 *     [--attach=10] [--dry-run] [--limit=0]
 *
 * 退出码：0 全部处理完成（单本失败会列出但不阻断其余）；1 参数/连接错误。
 */
'use strict';

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';

import { importReferenceBook } from '@novel/ai-engine';
import { createPgPool, createRepositories } from '@novel/storage';
import { loadConfig } from '@novel/server';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const SUPPORTED = new Set(['.txt', '.docx', '.epub']);

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((item) => item.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

function argsOf(argv: readonly string[], name: string): string[] {
  return argv
    .filter((item) => item.startsWith(`--${name}=`))
    .map((item) => item.slice(`--${name}=`.length));
}

function flagOn(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

async function walk(dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function cleanTitle(filePath: string): string {
  const raw = basename(filePath, extname(filePath));
  return raw
    .replace(/_\d{8}_\d{6}$/u, '')
    .replace(/ \(\d+\)$/u, '')
    .trim();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const workId = argOf(argv, 'work-id');
  const dirs = argsOf(argv, 'dir').map((dir) => resolve(dir));
  if (workId === null || dirs.length === 0) {
    throw new Error('用法：--work-id=<uuid> --dir=<目录> [--dir=...] [--attach=10] [--dry-run]');
  }
  const attachLimit = Math.max(0, Number(argOf(argv, 'attach') ?? '10'));
  const limit = Math.max(0, Number(argOf(argv, 'limit') ?? '0'));
  const dryRun = flagOn(argv, 'dry-run');

  const config = loadConfig();
  const target = parseTarget(argv, 'dev');
  const pool = createPgPool(resolveTargetUrl(config, target));
  const repos = createRepositories(pool, { dataDir: config.dataDir });
  const sql = pool;
  const libraryDir = join(config.dataDir, 'refs', 'library');
  await mkdir(libraryDir, { recursive: true });

  // 书是库级资产，作品在这里只是 anchor（importReferenceBook 要写一条挂载行）。
  // --attach=0 时这条挂载跑完就摘掉，所以已删除的作品行也能当 anchor：
  // 库里一部存活作品都没有时，素材池照样进得了书。
  const work = await sql.query<{ id: string; deleted_at: string | null }>(
    'SELECT id, deleted_at FROM works WHERE id = $1',
    [workId],
  );
  if (work.rowCount === 0) throw new Error(`作品 ${workId} 不存在`);
  if (work.rows[0]?.deleted_at !== null && attachLimit > 0) {
    throw new Error(`作品 ${workId} 已删除，不能挂书：只入素材池请加 --attach=0`);
  }

  const files: string[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      process.stderr.write(`⚠️ 目录不存在：${dir}\n`);
      continue;
    }
    const found: string[] = [];
    await walk(dir, found);
    files.push(...found);
  }

  const supported = files.filter((file) => SUPPORTED.has(extname(file).toLowerCase()));
  const unsupported = files.length - supported.length;
  const selected = limit === 0 ? supported : supported.slice(0, limit);
  const linked = await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM work_refs WHERE work_id = $1', [workId]);
  let attachCount = linked.rows[0]?.n ?? 0;

  const seenHash = new Map<string, string>();
  const summary = {
    workId,
    scanned: files.length,
    unsupported,
    selected: selected.length,
    unique: 0,
    duplicates: 0,
    imported: 0,
    attached: 0,
    libraryOnly: 0,
    failed: 0,
    totalWords: 0,
    failures: [] as { file: string; error: string }[],
  };

  for (const [index, file] of selected.entries()) {
    const size = (await stat(file)).size;
    if (size === 0) {
      summary.failed += 1;
      summary.failures.push({ file: basename(file), error: '空文件' });
      continue;
    }
    const fileHash = await hashFile(file);
    const existing = await sql.query<{ id: string; title: string; status: string }>(
      'SELECT id, title, status FROM refs WHERE file_hash = $1',
      [fileHash],
    );
    const known = seenHash.get(fileHash) ?? existing.rows[0]?.id;
    if (known !== undefined) {
      summary.duplicates += 1;
      seenHash.set(fileHash, known);
      if (attachCount < attachLimit && existing.rows[0] !== undefined) {
        await repos.refs.attach(workId, known, true);
        attachCount += 1;
        summary.attached += 1;
      }
      process.stdout.write(`[${String(index + 1)}/${String(selected.length)}] 重复跳过 ${basename(file)}\n`);
      continue;
    }
    seenHash.set(fileHash, 'pending');
    summary.unique += 1;
    if (dryRun) {
      process.stdout.write(`[${String(index + 1)}/${String(selected.length)}] 将导入 ${basename(file)}\n`);
      continue;
    }

    const ext = extname(file).toLowerCase();
    const targetPath = join(libraryDir, `${randomUUID()}${ext}`);
    await copyFile(file, targetPath);
    const outcome = await importReferenceBook(
      { refs: repos.refs, uow: repos.uow },
      { workId, filePath: targetPath, title: cleanTitle(file) },
    );
    if (!outcome.ok) {
      summary.failed += 1;
      summary.failures.push({ file: basename(file), error: `${outcome.code}: ${outcome.message}` });
      await unlink(targetPath).catch(() => undefined);
      seenHash.delete(fileHash);
      process.stderr.write(`[${String(index + 1)}/${String(selected.length)}] 失败 ${basename(file)}：${outcome.code}\n`);
      continue;
    }
    seenHash.set(fileHash, outcome.refId);
    summary.imported += 1;
    summary.totalWords += outcome.wordCount;
    if (attachCount < attachLimit) {
      attachCount += 1;
      summary.attached += 1;
    } else {
      await repos.refs.detach(workId, outcome.refId);
      summary.libraryOnly += 1;
    }
    process.stdout.write(
      `[${String(index + 1)}/${String(selected.length)}] ${basename(file)} → ${outcome.refId}（${String(outcome.chapterCount)} 章 / ${String(outcome.wordCount)} 字）\n`,
    );
  }

  const finalLinked = await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM work_refs WHERE work_id = $1', [workId]);
  const finalRefs = await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM refs');
  const finalChunks = await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM ref_chunks');
  console.log(
    JSON.stringify(
      {
        ...summary,
        dryRun,
        attachedNow: finalLinked.rows[0]?.n ?? 0,
        libraryRefs: finalRefs.rows[0]?.n ?? 0,
        libraryChunks: finalChunks.rows[0]?.n ?? 0,
      },
      null,
      2,
    ),
  );
  await pool.end();
}

void main().catch((error: unknown) => {
  process.stderr.write(`import-ref-library 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
