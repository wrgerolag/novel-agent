/**
 * 性能基准 ①：单章生成时延（S1-QA-05）。
 *
 * 30 章真实模型生成，输出 P50/P95 与 TTFT；按模型 TPS 分档卡阈值：
 * A 档（≥150 tok/s）≤45s / B 档（80–150）≤75s / C 档（<80）≤150s。
 *
 * **必须显式配置真实模型**（不配置则写 observe，不假装跑过）：
 *   BENCH_MODEL_BASE_URL=https://api.deepseek.com/v1
 *   BENCH_MODEL_API_KEY=sk-...
 *   BENCH_MODEL_NAME=deepseek-chat
 *   BENCH_MODEL_TIER=A|B|C
 *
 * 用法：pnpm bench:chapter --target=test
 * 产物：`bench/reports/.bench-chapter.json`
 */
'use strict';

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { createOpenAiCompatibleGateway } from '@novel/ai-engine';
import { loadConfig } from '@novel/server';
import { createChapterRuntime } from '@novel/server/chapter/runtime';
import { createLogger } from '@novel/server/logger';
import { createAuthoringStore, createRepositories } from '@novel/storage';
import { Pool } from 'pg';

import { parseTarget, resolveTargetUrl } from './lib/db-target';

const CHAPTERS = 30;
const TIER_LIMIT: Readonly<Record<'A' | 'B' | 'C', number>> = { A: 45_000, B: 75_000, C: 150_000 };
const logger = createLogger('bench-chapter', 'error');

const L0 = {
  genre: '悬疑',
  theme: '记忆与身份',
  centralConflict: '追查被篡改的记忆',
  ending: '保留残缺的真实',
  pov: '第三人称限知',
  pacing: '冷静克制',
  lengthTarget: '5 万字',
  mainCharacters: ['林晚', '沈鸦'],
  worldHook: '记忆可以存档',
  sellingPoint: '档案员视角',
};

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index] as number;
}

async function main(): Promise<void> {
  const target = parseTarget(process.argv.slice(2), 'test');
  if (target !== 'test') throw new Error('bench:chapter 会写库，只允许 --target=test');

  const baseUrl = process.env.BENCH_MODEL_BASE_URL ?? '';
  const apiKey = process.env.BENCH_MODEL_API_KEY ?? '';
  const model = process.env.BENCH_MODEL_NAME ?? '';
  const tier = (process.env.BENCH_MODEL_TIER ?? 'B') as 'A' | 'B' | 'C';
  const outPath = resolve('bench/reports/.bench-chapter.json');
  await mkdir(resolve('bench/reports'), { recursive: true });

  if (baseUrl === '' || apiKey === '' || model === '') {
    const payload = {
      generatedAt: new Date().toISOString(),
      status: 'observe' as const,
      reason: '未配置真实模型（BENCH_MODEL_BASE_URL / API_KEY / NAME）；FakeProvider 时延不构成 G3 证据',
      chapters: CHAPTERS,
    };
    await writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stdout.write(`observe：${payload.reason}\n`);
    return;
  }

  const config = loadConfig();
  const pool = new Pool({ connectionString: resolveTargetUrl(config, target), max: 4 });
  const repos = createRepositories(pool, { dataDir: config.dataDir });
  const authoring = createAuthoringStore(pool);
  let workId = '';
  const results: { chapterNo: number; durationMs: number; ttftMs: number | null; status: string }[] = [];

  try {
    await authoring.putAppSettings({ exfiltrationAck: true });
    const work = await repos.works.create({ title: `__bench_chapter__${String(Date.now())}` });
    workId = work.id;

    const l0 = await authoring.createOutline({ workId, level: 'L0', payload: L0 });
    await authoring.confirmOutline(l0.id);
    const l1 = await authoring.createOutline({
      workId,
      level: 'L1',
      parentId: l0.id,
      payload: { volumes: [{ no: 1, events: ['档案出现'] }] },
    });
    await authoring.confirmOutline(l1.id);
    const l2 = await authoring.createOutline({
      workId,
      level: 'L2',
      parentId: l1.id,
      chapters: Array.from({ length: CHAPTERS }, (_, index) => ({
        chapterNo: index + 1,
        title: `第 ${String(index + 1)} 章`,
        events: [`事件 ${String(index + 1)}`],
        hook: `钩子 ${String(index + 1)}`,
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
      gatewayFactory: () => createOpenAiCompatibleGateway({ baseUrl, apiKey, model }),
    });

    for (let index = 0; index < chapterIds.length; index += 1) {
      const chapterId = chapterIds[index] as string;
      const started = await runtime.startGeneration(chapterId, {
        idempotencyKey: `bench-${String(index + 1)}`,
      });
      await runtime.drain();
      const generation = await runtime.getGeneration(started.generationId);
      results.push({
        chapterNo: index + 1,
        durationMs: generation.durationMs ?? 0,
        ttftMs: generation.ttftMs,
        status: generation.status,
      });
      process.stdout.write(
        `第 ${String(index + 1)} 章：${generation.status} · ${String(generation.durationMs ?? 0)}ms（TTFT ${generation.ttftMs === null ? 'n/a' : `${String(generation.ttftMs)}ms`}）\n`,
      );
      if (generation.status !== 'completed') break;
    }

    const durations = results.map((item) => item.durationMs).sort((a, b) => a - b);
    const ttfts = results
      .map((item) => item.ttftMs)
      .filter((value): value is number => value !== null)
      .sort((a, b) => a - b);
    const p50 = percentile(durations, 0.5);
    const p95 = percentile(durations, 0.95);
    const limit = TIER_LIMIT[tier];
    const completed = results.filter((item) => item.status === 'completed').length;

    const payload = {
      generatedAt: new Date().toISOString(),
      status: completed === CHAPTERS && p95 <= limit ? ('pass' as const) : ('fail' as const),
      tier,
      limitMs: limit,
      model,
      completed,
      total: CHAPTERS,
      p50Ms: p50,
      p95Ms: p95,
      ttftP50Ms: percentile(ttfts, 0.5),
      ttftP95Ms: percentile(ttfts, 0.95),
      results,
    };
    await writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `P50 ${String(p50)}ms / P95 ${String(p95)}ms（${tier} 档阈值 ${String(limit)}ms）· TTFT P95 ${String(payload.ttftP95Ms)}ms · 完成 ${String(completed)}/${String(CHAPTERS)}\n`,
    );
    if (payload.status === 'fail') process.exitCode = 1;
  } finally {
    if (workId !== '') {
      await pool.query('DELETE FROM works WHERE id = $1', [workId]).catch(() => undefined);
    }
    await pool.end().catch(() => undefined);
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
