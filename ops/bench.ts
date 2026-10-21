/**
 * 性能基准套件编排与报告（S1-QA-05）。
 *
 * 用法：
 *   pnpm bench                # 跑 ② 解析/切块/嵌入 + ① 单章（无模型则 observe）
 *   pnpm bench --with-ui      # 额外跑 ③ 2000 章 UI（需 server 7801 + ui 5173）
 *
 * 产物：`bench/reports/{YYYY-MM-DD}-{gitSha}.md`，含环境、三项指标、失败项清单。
 * 结论口径：pass / fail / observe；没有真实数据时只能 observe。
 */
'use strict';

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, release, totalmem } from 'node:os';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const TSX_CLI = require.resolve('tsx/cli');

interface IngestBook {
  readonly index: number;
  readonly words: number;
  readonly chunks: number;
  readonly parseMs: number;
  readonly chunkMs: number;
  readonly embedInsertMs: number;
  readonly embedMs: number;
  readonly writeMs: number;
}

interface IngestPayload {
  readonly generatedAt: string;
  readonly totalWords: number;
  readonly totalMs: number;
  readonly books: readonly IngestBook[];
}

interface ChapterPayload {
  readonly status: 'pass' | 'fail' | 'observe';
  readonly reason?: string;
  readonly tier?: string;
  readonly limitMs?: number;
  readonly model?: string;
  readonly completed?: number;
  readonly total?: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
  readonly ttftP50Ms?: number;
  readonly ttftP95Ms?: number;
}

interface UiPayload {
  readonly status: 'pass' | 'fail' | 'observe';
  readonly reason?: string;
  readonly loadMs?: number;
  readonly navMs?: number;
  readonly fps?: number;
  readonly maxGapMs?: number;
  readonly memoryMb?: number;
  readonly exportedChapters?: number;
  readonly consoleErrors?: readonly string[];
}

function sh(command: string, args: readonly string[], allowFailure = false): string {
  try {
    return execFileSync(command, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (allowFailure) return '';
    throw error;
  }
}

/** 用当前 Node + tsx CLI 跑子脚本（Windows 下不依赖 npx.cmd）。 */
function runScript(script: string, args: readonly string[], allowFailure = false): string {
  try {
    return execFileSync(process.execPath, [TSX_CLI, script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (allowFailure) return '';
    throw error;
  }
}

function sha(): string {
  const value = sh('git', ['rev-parse', '--short', 'HEAD'], true).trim();
  return value === '' ? 'unknown' : value;
}

function readJson<T>(path: string): T | null {
  const full = resolve(path);
  if (!existsSync(full)) return null;
  try {
    return JSON.parse(readFileSync(full, 'utf8')) as T;
  } catch {
    return null;
  }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round(((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2)
    : (sorted[middle] as number);
}

function mark(ok: boolean): string {
  return ok ? '**pass**' : '**fail**';
}

function main(): void {
  const args = process.argv.slice(2);
  const withUi = args.includes('--with-ui');
  const failures: string[] = [];

  process.stdout.write('▶ ② 解析 / 切块 / 嵌入落库\n');
  try {
    runScript('ops/bench-ingest.ts', ['--target=test']);
  } catch (error) {
    failures.push(`bench:ingest 执行失败：${error instanceof Error ? error.message : String(error)}`);
  }

  process.stdout.write('\n▶ ① 单章时延（无真实模型则为 observe）\n');
  try {
    runScript('ops/bench-chapter.ts', ['--target=test'], true);
  } catch (error) {
    failures.push(`bench:chapter 执行失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const uiPath = resolve('bench/reports/.bench-ui.json');
  if (withUi) {
    process.stdout.write('\n▶ ③ 2000 章 UI（需 server/ui 已启动）\n');
    try {
      runScript('ops/ui-workspace-perf.ts', [`--json-out=${uiPath}`]);
    } catch (error) {
      failures.push(`bench:ui 执行失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const ingest = readJson<IngestPayload>('bench/reports/.bench-ingest.json');
  const chapter = readJson<ChapterPayload>('bench/reports/.bench-chapter.json');
  const ui = readJson<UiPayload>(uiPath);

  const ingestRows: string[] = [];
  let ingestOk = false;
  if (ingest === null) {
    ingestRows.push('| 解析 / 切块 / 嵌入 | 未运行 | — | **observe** |');
  } else {
    const parse = median(ingest.books.map((book) => book.parseMs));
    const chunk = median(ingest.books.map((book) => book.chunkMs));
    const embed = median(ingest.books.map((book) => book.embedInsertMs));
    const parseOk = parse <= 90_000;
    const chunkOk = chunk <= 90_000;
    const embedOk = embed <= 120_000;
    const totalOk = ingest.totalMs <= 13 * 60_000;
    ingestOk = parseOk && chunkOk && embedOk && totalOk;
    ingestRows.push(
      `| 50 万字 · 解析 | ${String(parse)}ms（3 本中位） | ≤90s | ${mark(parseOk)} |`,
      `| 50 万字 · 切块 | ${String(chunk)}ms | ≤90s | ${mark(chunkOk)} |`,
      `| 50 万字 · 嵌入+落库 | ${String(embed)}ms | ≤120s | ${mark(embedOk)} |`,
      `| 3 本合计（${String(ingest.totalWords)} 字） | ${(ingest.totalMs / 60_000).toFixed(2)}min | ≤13min | ${mark(totalOk)} |`,
    );
    if (!ingestOk) failures.push('解析/切块/嵌入指标超阈值');
  }

  const chapterRows: string[] = [];
  if (chapter === null) {
    chapterRows.push('| 单章时延 | 未运行 | — | **observe** |');
  } else if (chapter.status === 'observe') {
    chapterRows.push(`| 单章时延 | ${chapter.reason ?? '未配置模型'} | — | **observe** |`);
  } else {
    chapterRows.push(
      `| 单章 P50 / P95 | ${String(chapter.p50Ms ?? 0)}ms / ${String(chapter.p95Ms ?? 0)}ms | ${String(chapter.tier ?? '?')} 档 ≤${String(chapter.limitMs ?? 0)}ms | ${mark(chapter.status === 'pass')} |`,
      `| TTFT P50 / P95 | ${String(chapter.ttftP50Ms ?? 0)}ms / ${String(chapter.ttftP95Ms ?? 0)}ms | 记录项 | observe |`,
      `| 完成章数 | ${String(chapter.completed ?? 0)}/${String(chapter.total ?? 0)} | 30/30 | ${mark(chapter.completed === chapter.total)} |`,
    );
    if (chapter.status === 'fail') failures.push('单章 P95 或完成率未达标');
  }

  const uiRows: string[] = [];
  if (ui === null) {
    uiRows.push('| 2000 章 UI | 未运行（需 server/ui 与 Chrome） | — | **observe** |');
  } else if (ui.status === 'observe') {
    uiRows.push(`| 2000 章 UI | ${ui.reason ?? '未运行'} | — | **observe** |`);
  } else {
    uiRows.push(
      `| 打开耗时 | ${String(ui.loadMs ?? -1)}ms | ≤3000ms | ${mark((ui.loadMs ?? 99999) <= 3000)} |`,
      `| 滚动 FPS | ${String(ui.fps ?? 0)} | ≥50 | ${mark((ui.fps ?? 0) >= 50)} |`,
      `| JS 堆峰值 | ${String(ui.memoryMb ?? 0)}MB | 记录项 | observe |`,
      `| 导出章数 | ${String(ui.exportedChapters ?? 0)} | =5 | ${mark(ui.exportedChapters === 5)} |`,
    );
    if (ui.status === 'fail') failures.push('UI 性能未达标（见控制台输出）');
  }

  const report = [
    `# 性能基准报告 ${new Date().toISOString().slice(0, 10)}（${sha()}）`,
    '',
    '## 环境',
    '',
    `- Node：${process.version} / ${process.platform} ${release()}`,
    `- CPU：${cpus()[0]?.model ?? 'unknown'}（${String(cpus().length)} 线程）`,
    `- 内存：${(totalmem() / 1024 ** 3).toFixed(1)}GB`,
    `- 目标库：novel_agent_test（PG 5433）`,
    `- 模型：${chapter?.model ?? '未配置（observe）'}`,
    `- 嵌入：确定性 hash（dim=1024），只代表工程吞吐`,
    '',
    '## ① 单章生成时延（G3）',
    '',
    '| 指标 | 观测 | 阈值 | 结论 |',
    '|---|---|---|---|',
    ...chapterRows,
    '',
    '## ② 解析 / 切块 / 嵌入（G3）',
    '',
    '| 指标 | 观测 | 阈值 | 结论 |',
    '|---|---|---|---|',
    ...ingestRows,
    '',
    '## ③ 2000 章作品 UI（G3）',
    '',
    '| 指标 | 观测 | 阈值 | 结论 |',
    '|---|---|---|---|',
    ...uiRows,
    '',
    '## 失败项清单',
    '',
    failures.length === 0 ? '- 无（observe 项不计失败，但不得当作通过）' : failures.map((item) => `- ${item}`).join('\n'),
    '',
    '## 说明',
    '',
    '- 单章时延必须用真实模型测；FakeProvider 的时延不构成 G3 证据。',
    '- 嵌入为 hash 实现，真实 API 嵌入需另测并在报告中注明模型与 TPS 来源。',
    '- UI 项需先启动 server（7801，test 库）与 ui（5173），并已跑 `pnpm fixtures:2000 --target=test`。',
    '',
  ].join('\n');

  const out = resolve(`bench/reports/${new Date().toISOString().slice(0, 10)}-${sha()}.md`);
  // 报告文件名与被测提交绑定，便于与上一版对比
  writeFileSync(out, report, 'utf8');
  process.stdout.write(`\n${report}\n报告已写入 ${out}\n`);

  if (failures.length > 0) process.exitCode = 1;
}

main();
