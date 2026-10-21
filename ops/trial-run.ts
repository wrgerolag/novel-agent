/**
 * S1-DLV-01 试运行 1：一部 5 万字短篇的全流程（建作品 → 档案/圣经 → 大纲 → 17 章生成 → 采纳 → 导出）
 * + 附录 H 指标记录 + G3 三项引用。
 *
 * 模型：
 * - 配置 `BENCH_MODEL_*` 时用真实模型（产生有效的时延/成本数据）；
 * - 否则用 FakeProvider（只证明工程链路与吞吐，质量/成本/时延一律 observe）。
 *
 * 用法：pnpm trial --target=test
 * 产物：`bench/reports/{date}-trial-run-v1.md` + `.trial-run.json`
 */
'use strict';

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { createFakeGateway, createOpenAiCompatibleGateway } from '@novel/ai-engine';
import { loadConfig } from '@novel/server';
import { createChapterRuntime } from '@novel/server/chapter/runtime';
import { createLogger } from '@novel/server/logger';
import { createTransferRuntime } from '@novel/server/transfer/runtime';
import { createAuthoringStore, createRepositories, createTransferStore } from '@novel/storage';
import { Pool } from 'pg';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const CHAPTERS = 17;
const WORDS_PER_CHAPTER = 3_200;
const TITLE = '试运行 1 · 雨停之前';

const L0 = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '档案员追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '冷静克制，慢热',
  lengthTarget: '5 万字',
  mainCharacters: ['林晚', '沈鸦'],
  worldHook: '记忆可以被机构存档',
  sellingPoint: '档案馆视角的悬疑',
};

function chapterText(no: number): string {
  const base = `第 ${String(no)} 章。雨落在旧档案馆的瓦上，林晚把第 ${String(no)} 份档案摊开。`;
  const body = `${base}沈鸦站在窗边，没有回头。她说，这份档案不该存在。林晚没有回答，只把灯芯挑亮了一些。`;
  return body.repeat(Math.ceil(WORDS_PER_CHAPTER / body.length)).slice(0, WORDS_PER_CHAPTER);
}

function percentile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index] as number;
}

interface G3 {
  readonly ingest: { readonly totalMs: number; readonly totalWords: number } | null;
  readonly chapter: { readonly status: string; readonly p95Ms?: number } | null;
  readonly ui: { readonly status: string; readonly loadMs?: number; readonly fps?: number } | null;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(resolve(path), 'utf8')) as T;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const target = parseTarget(process.argv.slice(2), 'test');
  if (target !== 'test') throw new Error('trial 会写库，只允许 --target=test');

  const config = loadConfig();
  const logger = createLogger('trial-run', 'error');
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  const repos = createRepositories(pool, { dataDir: config.dataDir });
  const authoring = createAuthoringStore(pool);
  const transfers = createTransferStore(pool);
  const baseUrl = process.env.BENCH_MODEL_BASE_URL ?? '';
  const apiKey = process.env.BENCH_MODEL_API_KEY ?? '';
  const model = process.env.BENCH_MODEL_NAME ?? '';
  const realModel = baseUrl !== '' && apiKey !== '' && model !== '';
  const startedAt = Date.now();
  let workId = '';

  try {
    await authoring.putAppSettings({ exfiltrationAck: true });
    // 试运行作品保留在 test 库供人工打开检查；重跑前清掉上一次的同名作品。
    await pool.query('DELETE FROM works WHERE title LIKE $1', [`${TITLE}%`]);
    const work = await repos.works.create({ title: `${TITLE} ${new Date().toISOString().slice(0, 10)}` });
    workId = work.id;

    // 档案 + 圣经（等价于用户在档案页确认）
    await authoring.createArchive(workId, {
      sourceKind: 'reference',
      plotSummary: '档案员林晚追查被机构篡改的记忆，与情报贩子沈鸦互相试探。',
      characters: [
        { name: '林晚', aliases: ['晚丫头'], role: '档案员', identity: '沈鸦旧识', traits: '克制', speech: '短句', firstChapterNo: 1, confidence: 0.92, evidence: null },
        { name: '沈鸦', aliases: null, role: '情报贩子', identity: '林晚旧识', traits: '多疑', speech: '低沉', firstChapterNo: 1, confidence: 0.88, evidence: null },
      ],
      relations: [{ fromName: '沈鸦', relation: '旧识', toName: '林晚', confidence: 0.8, evidence: null }],
      world: [{ name: '记忆档案馆', rule: '只在夜间开放', taboo: '禁止携带火种', evidence: null }],
      style: {
        avgSentenceLen: 18.2,
        sentenceCv: 0.42,
        dialogueRatio: 0.31,
        metaphorDensity: 1.1,
        idiomDensity: 0.2,
        pov: '第三人称限知',
        paragraphRhythm: '短段',
        features: ['平均句长 18 字', '对话占比约 31%'],
        samples: [],
      },
    });
    const proposals = await authoring.createEntityProposals({
      workId,
      characters: [
        { name: '林晚', payload: { name: '林晚', role: '档案员', identity: '沈鸦旧识', traits: '克制', speech: '短句' } },
        { name: '沈鸦', payload: { name: '沈鸦', role: '情报贩子', identity: '林晚旧识', traits: '多疑', speech: '低沉' } },
      ],
      world: [{ name: '记忆档案馆', payload: { name: '记忆档案馆', rule: '只在夜间开放', taboo: '禁止携带火种' } }],
    });
    for (const proposal of proposals) {
      await authoring.decideEntityProposal(proposal.id, 'approve');
    }

    // 大纲 L0 → L1 → L2
    const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0 });
    await authoring.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ no: 1, events: ['档案出现', '两人对坐', '真相揭开'] }] },
    });
    await authoring.confirmOutline(l1.id);
    const l2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      chapters: Array.from({ length: CHAPTERS }, (_, index) => ({
        chapterNo: index + 1,
        title: `第 ${String(index + 1)} 章`,
        events: [`事件 ${String(index + 1)}：林晚查档案`, `沈鸦给出线索 ${String(index + 1)}`],
        hook: `钩子 ${String(index + 1)}：档案上的名字`,
        wordTarget: WORDS_PER_CHAPTER,
      })),
    });
    await authoring.confirmOutline(l2.id);

    const chapterIds: string[] = [];
    for (let index = 0; index < CHAPTERS; index += 1) {
      const created = await repos.chapters.create({
        workId,
        chapterNo: index + 1,
        title: `第 ${String(index + 1)} 章`,
      });
      chapterIds.push(created.id);
    }

    const runtime = createChapterRuntime({
      config,
      logger,
      pool,
      gatewayFactory: () =>
        realModel
          ? createOpenAiCompatibleGateway({ baseUrl, apiKey, model })
          : createFakeGateway([{ text: chapterText(1) }]),
    });

    const rows: { chapterNo: number; status: string; durationMs: number; ttftMs: number | null; words: number }[] = [];
    for (let index = 0; index < chapterIds.length; index += 1) {
      const chapterId = chapterIds[index] as string;
      const started = await runtime.startGeneration(chapterId, { idempotencyKey: `trial-${String(index + 1)}` });
      await runtime.drain();
      const generation = await runtime.getGeneration(started.generationId);
      if (generation.status === 'completed' && generation.version !== null) {
        await runtime.adopt(chapterId, generation.version.id);
      }
      rows.push({
        chapterNo: index + 1,
        status: generation.status,
        durationMs: generation.durationMs ?? 0,
        ttftMs: generation.ttftMs,
        words: generation.version?.wordCount ?? 0,
      });
      process.stdout.write(
        `第 ${String(index + 1)} 章 ${generation.status} · ${String(generation.durationMs ?? 0)}ms · ${String(generation.version?.wordCount ?? 0)} 字\n`,
      );
      if (generation.status !== 'completed') break;
    }

    // 导出 txt
    const transfer = createTransferRuntime({ config, logger, pool, transferStore: transfers });
    const exported = await transfer.createExport(workId, { format: 'txt', scope: { scope: 'all' } });
    await transfer.drain();
    const record = await transfer.getExport(exported.exportId);
    const download = record.status === 'completed' ? await transfer.downloadExport(exported.exportId) : null;

    const durations = rows.map((row) => row.durationMs);
    const ttfts = rows.map((row) => row.ttftMs).filter((value): value is number => value !== null);
    const totalWords = rows.reduce((sum, row) => sum + row.words, 0);
    const completed = rows.filter((row) => row.status === 'completed').length;
    const elapsedMs = Date.now() - startedAt;

    const g3 = {
      ingest: await readJson<{ totalMs: number; totalWords: number }>('bench/reports/.bench-ingest.json'),
      chapter: await readJson<{ status: string; p95Ms?: number }>('bench/reports/.bench-chapter.json'),
      ui: await readJson<{ status: string; loadMs?: number; fps?: number }>('bench/reports/.bench-ui.json'),
    } satisfies G3;

    const qualityNote = realModel
      ? '真实模型运行：时延/成本可入 G3 与附录 H；一致性/修改率仍需人工判定'
      : 'FakeProvider 运行：只证明工程链路与吞吐；时延/成本/质量一律 observe';
    const pass = completed === CHAPTERS && totalWords >= 50_000 && record.status === 'completed';

    const report = [
      `# S1-DLV-01 试运行报告（${new Date().toISOString().slice(0, 10)}）`,
      '',
      `- 作品：${TITLE}（${String(CHAPTERS)} 章 / ${String(totalWords)} 字）· workId \`${workId}\``,
      `- 模型：${realModel ? model : 'FakeProvider'}（${qualityNote}）`,
      `- 流程耗时：${(elapsedMs / 1000).toFixed(1)}s`,
      `- 导出：${record.status} · ${record.fileName ?? '-'} · ${record.wordCount} 字${download === null ? '' : ` · ${download.path}`}`,
      `- 总体结论：**${pass ? 'PASS（工程链路）' : 'FAIL'}**；质量类指标 observe`,
      '',
      '## 1. 逐章结果',
      '',
      '| 章 | 状态 | 耗时 | TTFT | 字数 |',
      '|---|---|---|---|---|',
      ...rows.map(
        (row) =>
          `| ${String(row.chapterNo)} | ${row.status} | ${String(row.durationMs)}ms | ${row.ttftMs === null ? '-' : `${String(row.ttftMs)}ms`} | ${String(row.words)} |`,
      ),
      '',
      '## 2. 附录 H 指标（本次记录）',
      '',
      '| 指标 | 观测 | 结论 | 说明 |',
      '|---|---|---|---|',
      `| 单章时延 P50 / P95 | ${String(percentile(durations, 0.5))}ms / ${String(percentile(durations, 0.95))}ms | observe | ${realModel ? '待按模型 TPS 分档卡阈值' : 'FakeProvider，不作 G3 证据'} |`,
      `| TTFT P50 / P95 | ${String(percentile(ttfts, 0.5))}ms / ${String(percentile(ttfts, 0.95))}ms | observe | 同上 |`,
      `| 一致性问题 | 0（未做人工判定） | observe | 规则层未注入 ruleContext，需 S2 校准 |`,
      `| 人工修改率 | 0%（未人工编辑） | observe | 试运行未做人工润色 |`,
      `| 模型成本 | ${realModel ? '见 usage_ledger' : '¥0（FakeProvider）'} | observe | 真实成本需接价目表 |`,
      '',
      '## 3. G3 三项（引用 S1-QA-05 基准）',
      '',
      '| 项 | 观测 | 结论 |',
      '|---|---|---|',
      `| 单章 P95（真实模型 30 章） | ${g3.chapter === null || g3.chapter.status === 'observe' ? '未运行（observe）' : `${String(g3.chapter.p95Ms ?? 0)}ms`} | ${g3.chapter?.status ?? 'observe'} |`,
      `| 解析+切块+嵌入（50 万字） | ${g3.ingest === null ? '未运行' : `${(g3.ingest.totalMs / 1000).toFixed(2)}s（${String(g3.ingest.totalWords)} 字）`} | ${g3.ingest === null ? 'observe' : 'pass'} |`,
      `| 2000 章打开 / FPS | ${g3.ui === null ? '未运行' : `${String(g3.ui.loadMs ?? 0)}ms / ${String(g3.ui.fps ?? 0)}fps`} | ${g3.ui?.status ?? 'observe'} |`,
      '',
      `> **S1 G3 状态**：解析/切块/嵌入与 2000 章 UI ${g3.ingest !== null && g3.ui?.status === 'pass' ? '已达标' : '未全部达标'}；单章 P95 ${g3.chapter?.status === 'pass' ? '已达标' : '仍为 observe（未配置真实模型）'}。${g3.chapter?.status === 'pass' ? '三项闭环。' : '**因此 S1 门禁尚未完全闭环**，配置 BENCH_MODEL_* 后跑 pnpm bench:chapter 复测。'}`,
      '',
      '## 4. 缺陷清单',
      '',
      pass
        ? '- 本次运行未发现 P0 缺陷（工程链路）'
        : [
            completed < CHAPTERS ? `- 仅完成 ${String(completed)}/${String(CHAPTERS)} 章` : '',
            totalWords < 50_000 ? `- 总字数 ${String(totalWords)} < 50000` : '',
            record.status !== 'completed' ? `- 导出状态 ${record.status}` : '',
          ].filter((line) => line !== '').join('\n'),
      '- 已知限制：一致性/修改率/成本需真实模型与人工评分，见附录 H',
      '',
    ].join('\n');

    await mkdir(resolve('bench/reports'), { recursive: true });
    const out = resolve(`bench/reports/${new Date().toISOString().slice(0, 10)}-trial-run-v1.md`);
    await writeFile(out, report, 'utf8');
    await writeFile(
      resolve('bench/reports/.trial-run.json'),
      `${JSON.stringify({ workId, completed, totalWords, elapsedMs, exportStatus: record.status, rows }, null, 2)}\n`,
      'utf8',
    );
    process.stdout.write(`\n${report}\n报告已写入 ${out}\n`);
    if (!pass) process.exitCode = 1;
  } finally {
    // 成功时保留作品（试运行证据）；失败也保留，便于排查。
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
