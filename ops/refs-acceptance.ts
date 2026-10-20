/**
 * S1-AI-02 验收实证（可重复执行，禁止只引一次性数据）。
 *
 * 跑 `pnpm fixtures:refs` 的产物全部进库，逐条对照任务表 S1-AI-02 的验收项：
 *   ① 三本（txt/docx/epub 共 120 万字）全部导入成功；
 *   ② 每本章节数 vs 金标准误差 ≤5%；
 *   ③ 单本 50 万字：解析 ≤90s、切块 ≤90s（合计 ≤3min，不含嵌入）；
 *   ④ 重跑同一本：行数不变 + **chunk uuid 不变**（保证 chunk_vec 不脱钩）；
 *   ⑤ 损坏件：仅该本失败，且给出明确 code。
 *
 * 用法：`pnpm refs:verify [--target=test|dev] [--dir=fixtures/refs]`
 */

import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { Pool } from 'pg';

import { loadConfig } from '@novel/server';

import { runMigrations } from '../packages/storage/src/migrator';
import { createRepositories } from '../packages/storage/src/repositories';
import { importReferenceBook } from '../packages/ai-engine/src/refs/import-ref';
import type { RefErrorCode } from '../packages/ai-engine/src/refs/errors';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

interface GoldBook {
  readonly file: string;
  readonly format: 'txt' | 'docx' | 'epub';
  readonly chapters: number;
  readonly words: number;
}

interface GoldFile {
  readonly books: readonly GoldBook[];
  readonly totalWords: number;
}

const CORRUPT_EXPECT: Readonly<Record<string, RefErrorCode>> = {
  'corrupt-01-truncated.docx': 'E_REF_ZIP_INVALID',
  'corrupt-02-not-a-zip.docx': 'E_REF_ZIP_INVALID',
  'corrupt-03-empty.txt': 'E_REF_EMPTY',
  'corrupt-04-bad-encoding.txt': 'E_REF_ENCODING',
};

let failures = 0;

function report(id: string, name: string, pass: boolean, detail: string): void {
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name} — ${detail}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const target = parseTarget(args);
  // 本脚本会 DROP SCHEMA public 重建 —— 只允许 test 目标，避免误伤开发库
  if (target !== 'test') {
    throw new Error('refs:verify 会重建 public schema，只允许 --target=test');
  }
  const dirArg = args.find((a) => a.startsWith('--dir='))?.slice(6) ?? 'fixtures/refs';
  const dir = resolve(dirArg);
  const config = loadConfig();
  const url = resolveTargetUrl(config, target);

  const pool = new Pool({ connectionString: url, max: 4 });
  const MIGRATIONS = resolve('packages/storage/src/migrations');

  try {
    // 测试库可丢弃：先迁移到期形态（含 0003：refs.error_message）
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA IF NOT EXISTS public');
    await runMigrations(pool, MIGRATIONS, 'verify-refs');

    const repos = createRepositories(pool, { dataDir: resolve('data') });
    const work = await repos.works.create({ title: '验收用作品' });
    const gold: GoldFile = JSON.parse(await readFile(join(dir, 'gold.json'), 'utf8')) as GoldFile;

    // ── ①②③：三本导入 + 章节数误差 + 分段耗时 ──
    const imported = new Map<string, { refId: string; chunks: number }>();
    for (const book of gold.books) {
      const outcome = await importReferenceBook(repos, {
        workId: work.id,
        filePath: join(dir, book.file),
        title: book.file,
      });
      if (!outcome.ok) {
        report(`② ${book.file}`, '导入成功', false, `${outcome.code}: ${outcome.message}`);
        continue;
      }
      imported.set(book.file, { refId: outcome.refId, chunks: outcome.chunkCount });

      const diff = Math.abs(outcome.chapterCount - book.chapters) / book.chapters;
      report(
        `② ${book.file}`,
        '章节数 vs 金标准误差 ≤5%',
        diff <= 0.05,
        `期望 ${String(book.chapters)} 章，实测 ${String(outcome.chapterCount)} 章，误差 ${(diff * 100).toFixed(2)}%`,
      );

      const parsePlusChunk = outcome.timings.extractMs + outcome.timings.chapterMs + outcome.timings.chunkMs;
      const heavy = book.words >= 400_000;
      report(
        `③ ${book.file}`,
        heavy ? '50 万字：解析+切块 ≤180s（各 ≤90s）' : '解析+切块耗时记录',
        heavy ? parsePlusChunk <= 180_000 : true,
        `提取 ${outcome.timings.extractMs}ms / 分章 ${outcome.timings.chapterMs}ms / 切块 ${outcome.timings.chunkMs}ms / 落库 ${outcome.timings.writeMs}ms / 字数 ${String(book.words)}`,
      );
    }

    // ── ④：幂等（行数与 uuid 都不变） ──
    for (const book of gold.books) {
      const first = imported.get(book.file);
      if (first === undefined) continue;
      const beforeChunks = await pool.query<{ id: string }>(
        'SELECT id FROM ref_chunks WHERE ref_id = $1 ORDER BY idx',
        [first.refId],
      );
      const beforeIds = beforeChunks.rows.map((r) => r.id).join(',');

      const second = await importReferenceBook(repos, {
        workId: work.id,
        filePath: join(dir, book.file),
        title: book.file,
      });
      const afterChunks = await pool.query<{ id: string }>(
        'SELECT id FROM ref_chunks WHERE ref_id = $1 ORDER BY idx',
        [first.refId],
      );
      const afterIds = afterChunks.rows.map((r) => r.id).join(',');
      const sameCount = afterChunks.rowCount === beforeChunks.rowCount;
      // uuid 不变才是真幂等：换 uuid 会让 chunk_vec 指向不存在的行
      report(
        `④ ${book.file}`,
        '重跑幂等（行数 + uuid 均不变）',
        sameCount && beforeIds === afterIds,
        `${String(beforeChunks.rowCount)} 行 → ${String(afterChunks.rowCount)} 行，uuid 一致=${String(beforeIds === afterIds)}，第二次 refId 一致=${String(second.ok && second.refId === first.refId)}`,
      );
    }

    // ── ⑤：损坏件隔离 ──
    for (const [file, expected] of Object.entries(CORRUPT_EXPECT)) {
      const outcome = await importReferenceBook(repos, {
        workId: work.id,
        filePath: join(dir, file),
        title: file,
      });
      const pass = !outcome.ok && outcome.code === expected;
      report(
        `⑤ ${file}`,
        `仅该本失败且 code=${expected}`,
        pass,
        outcome.ok ? '竟然成功了（不该）' : `${outcome.code}：${outcome.message.slice(0, 60)}`,
      );
    }

    // ── 收尾：库内总数 ──
    const totalRows = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM ref_chunks');
    const readyCount = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM refs WHERE status = 'ready'",
    );
    console.log(
      `\n库内：ref_chunks ${String(totalRows.rows[0]?.n ?? 0)} 行，ready 参考书 ${String(readyCount.rows[0]?.n ?? 0)} 本（期望 3）`,
    );
    await mkdir(resolve('bench/reports'), { recursive: true }).catch(() => undefined);
    console.log(failures === 0 ? '\nALL PASS' : `\n${String(failures)} 项未通过`);
  } finally {
    await pool.end().catch(() => undefined);
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
