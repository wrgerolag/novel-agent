#!/usr/bin/env tsx
/**
 * ops/bench-rerank —— 重排层 A/B（同一批候选，比「RRF 顺序」与「重排顺序」）。
 *
 * 为什么用「同一批候选」而不是「有/无重排各跑一次检索」：
 * 后者混进了两件事——召回集合变了（12 vs 50）与排序变了。只有固定候选集，
 * 指标差异才归因到重排本身，否则「重排更好」可能只是「召回更多」的功劳。
 *
 * 弱标注两种口径（都不完美，区别是「会不会自我命中」）：
 *
 * - `--mode=next-chapter`（默认）：查询 = 第 N 章正文末尾 120 字，正例 = 第 N+1 章的块。
 *   这是「续写场景」的自然检索需求，查询与正例**来自不同章**，不会自我命中；
 *   代价是查询偏「上一章的语气」，与真实生成期的「章纲查询」有分布差异。
 *
 * - `--mode=title`：查询 = 章标题，正例 = 本章块。
 *   ⚠️ 切块从**章标题行**开始（`ref_chunks.body` 首行就是 `第50章 …`），
 *   所以标题查询在词法路上必然精确命中自己，基线几乎恒为 hit@12=100%、MRR=1.0。
 *   只适合冒烟验证管线，不能用来判断重排收益。
 *
 * - `--queries=<file.json>`：人工查询集，唯一能出结论的口径。格式：
 *     [{ "query": "主角在地下室看到了什么", "chapterIdx": 50 }, ...]
 *   查询要「语义相关、用词不同」（同义改写/提问式），正例由 chapterIdx 指定。
 *
 * 只统计 `role='content'` 的章（上架感言/书籍信息本来就不该被召回）。
 * 三种口径都只适合看**相对**变化，不要拿绝对值当质量门禁。
 *
 * 用法：
 *   pnpm bench:rerank [--target=dev] [--ref=<refId>] [--mode=next-chapter|title|file]
 *                     [--queries=bench/queries/<name>.json]
 *                     [--top=12] [--candidates=50]
 *                     [--rerank-url=http://127.0.0.1:8090] [--rerank-model=bge-reranker-v2-m3]
 *                     [--max-queries=80] [--dry-run]
 *
 * 重排服务见 `ops/rerank-server.py`（TEI 兼容 `/rerank`）。
 */
'use strict';

import { readFile } from 'node:fs/promises';

import { Pool } from 'pg';

import { asSqlDb, createHttpRerankProvider } from '@novel/ai-engine';
import { EncryptedFileVault, createRepositories } from '@novel/storage';
import { loadConfig, resolveEmbeddingProvider } from '@novel/server';

import { join } from 'node:path';

import { recallReferencePassages } from '../packages/server/src/chapter/ref-recall';
import { parseTarget, resolveTargetUrl } from './lib/db-target';

function argOf(argv: readonly string[], name: string): string | null {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit === undefined ? null : hit.slice(`--${name}=`.length);
}

function flagOn(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

function intArg(argv: readonly string[], name: string, fallback: number): number {
  const raw = argOf(argv, name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} 必须是正整数`);
  return value;
}

interface BookRow {
  id: string;
  title: string;
  chunks: number;
  chapters: number;
}

interface ChapterRow {
  id: string;
  idx: number;
  title: string;
}

interface EvalCase {
  readonly query: string;
  readonly chapterIdx: number;
  readonly positives: ReadonlySet<string>;
}

interface Metrics {
  /** top-k 里至少命中 1 条正例的查询占比。 */
  readonly hitRate: number;
  /** 第一个命中正例的名次倒数（没命中记 0）。 */
  readonly mrr: number;
  readonly queries: number;
}

function computeMetrics(
  rankings: readonly (readonly string[])[],
  cases: readonly EvalCase[],
  topK: number,
): Metrics {
  let hits = 0;
  let mrrSum = 0;
  cases.forEach((item, index) => {
    const ranking = (rankings[index] ?? []).slice(0, topK);
    const position = ranking.findIndex((chunkId) => item.positives.has(chunkId));
    if (position >= 0) {
      hits += 1;
      mrrSum += 1 / (position + 1);
    }
  });
  return {
    hitRate: cases.length === 0 ? 0 : hits / cases.length,
    mrr: cases.length === 0 ? 0 : mrrSum / cases.length,
    queries: cases.length,
  };
}

function formatPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

const NEXT_CHAPTER_QUERY_CHARS = 120;

interface QueryFileRow {
  readonly query: string;
  readonly chapterIdx: number;
}

async function prepareCases(
  pool: Pool,
  refId: string,
  mode: 'next-chapter' | 'title' | 'file',
  queriesFile: readonly QueryFileRow[] | null,
  maxQueries: number,
): Promise<EvalCase[]> {
  const chapters = await pool.query<ChapterRow>(
    `SELECT id, idx, title FROM ref_chapters
      WHERE ref_id = $1 AND role = 'content' AND title IS NOT NULL AND length(title) >= 3
      ORDER BY idx`,
    [refId],
  );
  // 章 → 该章块（一次取全，避免逐章查询）
  const chunks = await pool.query<{ ref_chapter_id: string; id: string; idx: number; body: string }>(
    'SELECT id, ref_chapter_id, idx, body FROM ref_chunks WHERE ref_id = $1 ORDER BY idx',
    [refId],
  );
  const byChapter = new Map<string, Set<string>>();
  const lastBodyByChapter = new Map<string, string>();
  for (const row of chunks.rows) {
    const set = byChapter.get(row.ref_chapter_id) ?? new Set<string>();
    set.add(row.id);
    byChapter.set(row.ref_chapter_id, set);
    lastBodyByChapter.set(row.ref_chapter_id, row.body);
  }

  const cases: EvalCase[] = [];
  const ordered = chapters.rows;

  if (mode === 'file') {
    // 人工查询集：只按 chapterIdx 找正例，查询文本来自文件（同义改写，不含正文原句）
    const byIdx = new Map(ordered.map((chapter) => [chapter.idx, chapter]));
    for (const row of queriesFile ?? []) {
      const chapter = byIdx.get(row.chapterIdx);
      const positives = chapter === undefined ? undefined : byChapter.get(chapter.id);
      if (positives === undefined || positives.size === 0) continue;
      const query = row.query.trim();
      if (query === '') continue;
      cases.push({ query, chapterIdx: row.chapterIdx, positives });
      if (cases.length >= maxQueries) break;
    }
    return cases;
  }

  for (const [index, chapter] of ordered.entries()) {
    const positives = byChapter.get(chapter.id);
    if (positives === undefined || positives.size === 0) continue;

    let query: string;
    if (mode === 'title') {
      // 标题过长（含整段文案）不适合当查询；短标题（2 字章名）保留，真实生成期也会遇到
      const title = (chapter.title ?? '').trim();
      if (title.length > 40) continue;
      query = title;
    } else {
      // 续写式查询：上一章正文末尾 → 本章块（不同章，不会自我命中）
      const previous = ordered[index - 1];
      if (previous === undefined) continue;
      const tail = (lastBodyByChapter.get(previous.id) ?? '').replace(/\s+/gu, ' ').trim();
      if (tail.length < 40) continue;
      query = tail.slice(-NEXT_CHAPTER_QUERY_CHARS);
    }

    cases.push({ query, chapterIdx: chapter.idx, positives });
    if (cases.length >= maxQueries) break;
  }
  return cases;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const target = parseTarget(argv);
  const config = loadConfig();
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  const topK = intArg(argv, 'top', 12);
  const candidates = Math.max(intArg(argv, 'candidates', 50), topK);
  const maxQueries = intArg(argv, 'max-queries', 80);
  const rerankUrl = argOf(argv, 'rerank-url');
  const rerankModel = argOf(argv, 'rerank-model') ?? 'BAAI/bge-reranker-v2-m3';
  const queriesPath = argOf(argv, 'queries');
  const rawMode = argOf(argv, 'mode') ?? (queriesPath === null ? 'next-chapter' : 'file');
  if (rawMode !== 'next-chapter' && rawMode !== 'title' && rawMode !== 'file') {
    throw new Error('--mode 只允许 next-chapter / title / file');
  }
  if (rawMode === 'file' && queriesPath === null) {
    throw new Error('--mode=file 需要 --queries=<json>');
  }
  const mode = rawMode;
  const queryFileRows: QueryFileRow[] | null =
    queriesPath === null
      ? null
      : (JSON.parse(await readFile(queriesPath, 'utf8')) as QueryFileRow[]);

  try {
    const refArg = argOf(argv, 'ref');
    const books = await pool.query<BookRow>(
      `SELECT r.id, r.title,
              (SELECT count(*)::int FROM ref_chunks rc WHERE rc.ref_id = r.id) AS chunks,
              (SELECT count(*)::int FROM ref_chapters ch WHERE ch.ref_id = r.id AND ch.role = 'content') AS chapters
         FROM refs r
        WHERE r.status = 'ready'
          AND ($1::uuid IS NULL OR r.id = $1::uuid)
        ORDER BY chunks DESC`,
      [refArg],
    );
    const book = books.rows[0];
    if (book === undefined) {
      throw new Error('没有可用的参考书（需要 status=ready 且已分块）；先导入并解析一本书');
    }
    const cases = await prepareCases(pool, book.id, mode, queryFileRows, maxQueries);
    if (cases.length === 0) throw new Error(`《${book.title}》没有可用查询（章标题全为空）`);

    const modeLabel =
      mode === 'title'
        ? '章标题（⚠️ 与块首标题行重叠，基线通常满分，仅冒烟用）'
        : mode === 'file'
          ? `人工查询集 ${String(queriesPath ?? '')}`
          : '上一章末尾 120 字 → 下一章块（续写口径，通常 0 命中）';
    process.stdout.write(
      `\n参考书：《${book.title}》 ${String(book.chapters)} 正文章 / ${String(book.chunks)} 块\n` +
        `查询 ${String(cases.length)} 条：${modeLabel}｜候选 ${String(candidates)} → top ${String(topK)}\n\n`,
    );
    if (flagOn(argv, 'dry-run')) {
      for (const item of cases.slice(0, 20)) {
        process.stdout.write(`  - #${String(item.chapterIdx)} ${item.query}\n`);
      }
      return;
    }

    const db = asSqlDb(pool);
    const repos = createRepositories(pool, { dataDir: config.dataDir });
    const vault = new EncryptedFileVault({
      dir: join(config.dataDir, 'keys'),
      warn: (message) => process.stderr.write(`${message}\n`),
    });
    const embedding = await resolveEmbeddingProvider(repos, vault, {
      platformKeys: config.platformKeys,
      onWarn: (message) => process.stderr.write(`${message}\n`),
    });
    if (embedding === null) {
      process.stdout.write(
        '⚠️ 没有可用的嵌入模型：词法路对长查询整串 ILIKE 不命中，基线会接近 0。\n' +
          '   先在设置页配好嵌入模型（kind=embedding）再跑本基准。\n',
      );
    }
    const workRow = await pool.query<{ work_id: string }>(
      'SELECT work_id FROM work_refs WHERE ref_id = $1 ORDER BY work_id LIMIT 1',
      [book.id],
    );
    const workId = workRow.rows[0]?.work_id;

    const baselineRankings: string[][] = [];
    const rerankRankings: string[][] = [];
    const latency: number[] = [];
    let baselineMs = 0;

    const rerankProvider =
      rerankUrl === null
        ? null
        : createHttpRerankProvider({ baseUrl: rerankUrl, model: rerankModel, timeoutMs: 60_000 });

    // 真实链路（嵌入 + 粗召回 + 三路融合）：无重排 vs 有重排。
    // 注意候选数不同（无重排 12 / 有重排 50），差异同时包含「召回扩大」与「排序改善」，
    // 这正是产品口径；想只看排序，用 --mode=title 的同候选口径做不到，见文件头说明。
    const baselineStarted = Date.now();
    for (const item of cases) {
      const plain = await recallReferencePassages(
        { db, embedding },
        {
          refIds: [book.id],
          ...(workId === undefined ? {} : { workId }),
          query: item.query,
          limit: topK,
        },
      );
      baselineRankings.push(plain.passages.map((passage) => passage.chunkId));
    }
    baselineMs = Date.now() - baselineStarted;

    for (const item of cases) {
      if (rerankProvider === null) break;
      {
        const tick = Date.now();
        const boosted = await recallReferencePassages(
          { db, embedding, rerank: rerankProvider, rerankCandidateLimit: candidates },
          {
            refIds: [book.id],
            ...(workId === undefined ? {} : { workId }),
            query: item.query,
            limit: topK,
          },
        );
        latency.push(Date.now() - tick);
        rerankRankings.push(boosted.passages.map((passage) => passage.chunkId));
      }
    }
    const baseline = computeMetrics(baselineRankings, cases, topK);

    let reranked: Metrics | null = null;
    let rerankError: string | null = null;
    if (rerankProvider !== null) {
      reranked = computeMetrics(rerankRankings, cases, topK);
      const avg =
        latency.reduce((sum, value) => sum + value, 0) / Math.max(latency.length, 1) / 1000;
      process.stdout.write(
        `重排平均 ${avg.toFixed(2)}s/查询（${rerankModel}；含嵌入+检索+${String(candidates)} 条候选打分）\n`,
      );
    } else {
      rerankError = '未提供 --rerank-url，只跑了基线';
    }

    process.stdout.write(
      `\n真实链路（无重排，候选 12）耗时 ${(baselineMs / 1000).toFixed(1)}s\n` +
        `基线   hit@${String(topK)} = ${formatPct(baseline.hitRate)}   MRR = ${baseline.mrr.toFixed(3)}\n`,
    );
    if (reranked !== null) {
      const deltaHit = reranked.hitRate - baseline.hitRate;
      const deltaMrr = reranked.mrr - baseline.mrr;
      process.stdout.write(
        `重排   hit@${String(topK)} = ${formatPct(reranked.hitRate)}   MRR = ${reranked.mrr.toFixed(3)}   ` +
          `(Δhit ${deltaHit >= 0 ? '+' : ''}${formatPct(deltaHit)} / ΔMRR ${deltaMrr >= 0 ? '+' : ''}${deltaMrr.toFixed(3)})\n`,
      );
    } else {
      process.stdout.write(`\n${rerankError ?? ''}\n`);
      process.stdout.write(
        '起一个重排服务后可对比：\n' +
          '  pip install fastapi uvicorn sentence-transformers\n' +
          '  python ops/rerank-server.py --model BAAI/bge-reranker-v2-m3 --port 8090\n' +
          '  pnpm bench:rerank --rerank-url=http://127.0.0.1:8090\n',
      );
    }
    process.stdout.write('\n');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`bench-rerank 失败：${(error as Error).message}\n`);
  process.exitCode = 1;
});
