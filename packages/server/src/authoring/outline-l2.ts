/**
 * L2 章纲的「全书分批」规划（2026-11-06）。
 *
 * 背景：L2 原先被 `OUTLINE_L2_CHAPTERS_MAX=30` 截断——一本 80 万字、约 200 章的书
 * 只拿到前 30 章纲，后面的进度只能靠写正文时即兴发挥，节奏必然和 L1 卷纲脱节。
 *
 * 一条模型调用写不完 200 章（输出上限摆在那里），所以按批生成：
 * - 每批 `OUTLINE_L2_BATCH_CHAPTERS` 章，批与批之间串行、带上上一批最后一个 hook；
 * - 每批都告诉模型「本批属于第几卷、卷界多少、本卷核心事件是什么」，
 *   避免它在 10 章内把一整卷的剧情冲完（用户实踩：章纲进度飞快，卷纲还在第一卷）；
 * - 合批时按章号排序去重，缺号/重号在调用方校验。
 */
'use strict';

import type { ChatSampling } from '@novel/shared-types';
import { keyTerms, type ChatGateway } from '@novel/ai-engine';
import type { OutlineChapterInput } from '@novel/storage';

import { buildOutlineRangeBlock, OUTLINE_L2_TOTAL_MAX, type OutlineLevel } from './outline-candidates';
import {
  generateOutline,
  levelShapeHint,
  missingFieldsHint,
  renderOutlineSystem,
  type GenerateOutlineInput,
  type GeneratedOutline,
  type OutlineContextParts,
} from './outline-job';

/** 每批生成多少章。20 章 × 约 180 token ≈ 3.6k 输出，本机 9B 一轮 1–3 分钟。 */
export const OUTLINE_L2_BATCH_CHAPTERS = 20;

export interface L2BatchPlan {
  readonly batchNo: number;
  readonly batchCount: number;
  readonly startNo: number;
  readonly count: number;
}

/** 把 [startNo, totalChapters] 切成连续批次（末批可能不满）。 */
export function planL2Batches(
  startNo: number,
  totalChapters: number,
  batchSize: number = OUTLINE_L2_BATCH_CHAPTERS,
): readonly L2BatchPlan[] {
  const start = Math.max(1, Math.trunc(startNo));
  const total = Math.min(Math.trunc(totalChapters), OUTLINE_L2_TOTAL_MAX);
  const size = Math.max(1, Math.trunc(batchSize));
  // 起始章已越过全书末章：没有可排的批次（调用方据此报错，不静默生成空气）
  if (total < start) return [];
  const remaining = total - start + 1;
  if (remaining <= 0) return [];
  const batchCount = Math.ceil(remaining / size);
  const plans: L2BatchPlan[] = [];
  for (let index = 0; index < batchCount; index += 1) {
    const batchStart = start + index * size;
    plans.push({
      batchNo: index + 1,
      batchCount,
      startNo: batchStart,
      count: Math.min(size, total - batchStart + 1),
    });
  }
  return plans;
}

/** L1 卷纲里的一条卷界（只取节奏约束需要的字段）。 */
export interface OutlineVolumeBrief {
  readonly no: number;
  readonly title: string;
  readonly chapterFrom: number;
  readonly chapterTo: number;
  readonly coreEvent: string;
  readonly goal: string;
}

/** 从 L1 payload 里取卷界（脏数据一律跳过，不让一个坏卷把整批生成拖死）。 */
export function volumesOf(payload: Record<string, unknown> | null | undefined): readonly OutlineVolumeBrief[] {
  const raw = payload?.['volumes'];
  if (!Array.isArray(raw)) return [];
  const volumes: OutlineVolumeBrief[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const value = item as Record<string, unknown>;
    const from = Number(value['chapterFrom']);
    const to = Number(value['chapterTo']);
    if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) continue;
    volumes.push({
      no: Number.isInteger(Number(value['no'])) ? Number(value['no']) : volumes.length + 1,
      title: typeof value['title'] === 'string' ? value['title'] : `第${String(volumes.length + 1)}卷`,
      chapterFrom: from,
      chapterTo: to,
      coreEvent: typeof value['coreEvent'] === 'string' ? value['coreEvent'] : '',
      goal: typeof value['goal'] === 'string' ? value['goal'] : '',
    });
  }
  return volumes;
}

/** 本批起始章落在哪一卷（跨卷时以起始章所在卷为准，并在块里提示跨卷）。 */
export function volumeForBatch(
  volumes: readonly OutlineVolumeBrief[],
  startNo: number,
  endNo: number,
): { readonly volume: OutlineVolumeBrief; readonly crossesInto: OutlineVolumeBrief | null } | null {
  const volume = volumes.find((item) => startNo >= item.chapterFrom && startNo <= item.chapterTo);
  if (volume === undefined) return null;
  const next = volumes
    .filter((item) => item.chapterFrom > volume.chapterTo)
    .sort((a, b) => a.chapterFrom - b.chapterFrom)[0];
  const crosses = next !== undefined && endNo >= next.chapterFrom ? next : null;
  return { volume, crossesInto: crosses };
}

/** 合批：按章号排序、同章号保留后到的（重问修正优先）。 */
export function mergeL2Chapters(
  batches: readonly (readonly OutlineChapterInput[])[],
): readonly OutlineChapterInput[] {
  const byNo = new Map<number, OutlineChapterInput>();
  for (const batch of batches) {
    for (const chapter of batch) {
      byNo.set(chapter.chapterNo, chapter);
    }
  }
  return [...byNo.values()].sort((a, b) => a.chapterNo - b.chapterNo);
}

/** 缺号检查：返回第一个缺口（没有缺口返回 null）。给调用方写 warnings 用。 */
export function findChapterGap(
  chapters: readonly OutlineChapterInput[],
  startNo: number,
  totalChapters: number,
): number | null {
  const seen = new Set(chapters.map((chapter) => chapter.chapterNo));
  for (let no = startNo; no <= totalChapters; no += 1) {
    if (!seen.has(no)) return no;
  }
  return null;
}

// ── C5：L2 批内事件动词去重检查 ─────────────────────────────────────

/** 同一实词出现在批内超过该比例的章里就算「整批同型」的信号。 */
export const BATCH_EVENT_REPEAT_GATE = 0.6;

/** 少于这个章数的批谈不上「整批一个套路」，不做检查（单章批/3 章批必然互相像）。 */
const BATCH_EVENT_REPEAT_MIN_CHAPTERS = 5;

/**
 * 批内事件重复检查（C5）：避免同批 20 章都是「遇袭—反击—突破」。
 *
 * 口径是**实词覆盖率**而不是语言学意义的动词判定——中文动词识别没有轻量可靠的
 * 纯函数办法，而「反击」「突破」这类动作词本来也是 2 字实词，覆盖率口径能抓住同一件事：
 * 某个动作/物件词反复成为本批每章的主事件。只报告不阻断：章纲是给作者看的，作者才是裁判。
 */
export function batchEventRepeatWarnings(chapters: readonly OutlineChapterInput[]): string[] {
  if (chapters.length < BATCH_EVENT_REPEAT_MIN_CHAPTERS) return [];
  const perChapter = chapters.map((chapter) =>
    new Set(
      Array.isArray(chapter.events)
        ? keyTerms(chapter.events.filter((event): event is string => typeof event === 'string').join(' '))
        : [],
    ),
  );
  const coverage = new Map<string, number>();
  for (const terms of perChapter) {
    for (const term of terms) coverage.set(term, (coverage.get(term) ?? 0) + 1);
  }
  const total = perChapter.length;
  const repeated = [...coverage.entries()]
    .filter(([term, count]) => term.length >= 2 && count / total >= BATCH_EVENT_REPEAT_GATE)
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3);
  if (repeated.length === 0) return [];
  const listed = repeated
    .map(([term, count]) => `「${term}」（${String(count)}/${String(total)} 章）`)
    .join('、');
  return [`本批多个章的事件反复围绕 ${listed}，同批套路化风险高，采用前建议人工翻一遍。`];
}

export interface L2SeriesInput {
  readonly gateway: ChatGateway;
  readonly sampling?: ChatSampling;
  readonly templateContent: string;
  /** 模板变量（不含 chapterCount / 范围相关的键，分批时按批覆盖）。 */
  readonly vars: Readonly<Record<string, string | number | boolean | null>>;
  readonly baseContext: OutlineContextParts;
  readonly startNo: number;
  readonly totalChapters: number;
  readonly volumes?: readonly OutlineVolumeBrief[];
  readonly batchSize?: number;
  readonly temperatureForAttempt?: (attempt: number) => number;
  /** 场景挂钩（taskModelHooks 的返回值；scene 由调用方给）。 */
  readonly callHooks: Pick<
    GenerateOutlineInput,
    'scene' | 'isCancelled' | 'recordUsage' | 'onEvent' | 'timeoutMs'
  >;
  readonly isCancelled?: () => Promise<boolean>;
  readonly onBatch?: (batch: L2BatchPlan) => void | Promise<void>;
  /** 每批的用户消息（必须把章号区间写给模型）。 */
  readonly userIntro: (batch: L2BatchPlan, previousHook: string | null) => string;
}

export interface L2SeriesResult {
  readonly payload: Record<string, unknown> | null;
  readonly chapters: readonly OutlineChapterInput[];
  readonly warnings: readonly string[];
}

/**
 * 全书 L2 章纲的分批生成：一批一章表，合起来就是整本书的章纲。
 *
 * 停止条件只有两个：跑完所有批次，或作者取消（`isCancelled`，在**批与批之间**生效）。
 * 单批失败直接抛（由调用方记进候选 failures / 任务失败），不做静默跳过——
 * 缺一批的章纲比失败更糟：作者会以为全书都排好了。
 */
export async function generateL2Series(input: L2SeriesInput): Promise<L2SeriesResult> {
  const plans = planL2Batches(input.startNo, input.totalChapters, input.batchSize);
  if (plans.length === 0) {
    throw new Error(`章纲范围为空（起始第 ${String(input.startNo)} 章 / 全书 ${String(input.totalChapters)} 章）`);
  }
  const volumes = input.volumes ?? [];
  const batches: OutlineChapterInput[][] = [];
  const warnings: string[] = [];
  let payload: Record<string, unknown> | null = null;
  let previousHook: string | null = null;

  for (const plan of plans) {
    if (input.isCancelled !== undefined && (await input.isCancelled())) break;
    const endNo = plan.startNo + plan.count - 1;
    const picked = volumeForBatch(volumes, plan.startNo, endNo);
    const context: OutlineContextParts = {
      ...input.baseContext,
      chapterCount: plan.count,
      minChapterNo: plan.startNo,
      rangeBlock: buildOutlineRangeBlock({
        level: 'L2' satisfies OutlineLevel,
        startNo: plan.startNo,
        count: plan.count,
        totalChapters: input.totalChapters,
        lengthTarget: input.baseContext.lengthTarget ?? null,
        volume: picked?.volume ?? null,
        crossesInto: picked?.crossesInto ?? null,
      }),
    };
    const systemContent = renderOutlineSystem(
      input.templateContent,
      { ...input.vars, chapterCount: plan.count },
      context,
    );
    const intro = input.userIntro(plan, previousHook);
    const generated: GeneratedOutline = await generateOutline({
      gateway: input.gateway,
      ...(input.sampling === undefined ? {} : { sampling: input.sampling }),
      level: 'L2',
      context,
      systemContent,
      maxTokensCeiling: 32_000,
      // 每批至少 3 章，否则等于没展开
      minL2Chapters: Math.min(3, plan.count),
      // 章号上界：模型爱顺手把下一批也写了，越界会被判无效并重问
      maxChapterNo: endNo,
      ...(input.temperatureForAttempt === undefined
        ? {}
        : { temperatureForAttempt: input.temperatureForAttempt }),
      ...input.callHooks,
      userContentForAttempt: (attempt, lastFailure) =>
        attempt === 0
          ? intro
          : `${intro}上一次输出不合格（${lastFailure}）。请重新输出第 ${String(plan.startNo)}–${String(endNo)} 章的章表：` +
            levelShapeHint('L2') +
            (missingFieldsHint(lastFailure) === ''
              ? ''
              : `上一次缺少的字段是 ${missingFieldsHint(lastFailure)}，这次必须逐个写出来；`) +
            '章号必须严格落在本批区间内，不要解释、不要 Markdown 围栏。',
    });
    batches.push([...generated.chapters]);
    payload = payload ?? generated.payload;
    warnings.push(...generated.warnings);
    const lastChapter = generated.chapters[generated.chapters.length - 1];
    if (lastChapter !== undefined) previousHook = lastChapter.hook ?? null;
    await input.onBatch?.(plan);
  }

  const chapters = mergeL2Chapters(batches);
  const gap = findChapterGap(chapters, input.startNo, input.totalChapters);
  if (gap !== null) {
    // 缺号不阻断（作者可以先看已有的），但必须显式告知——否则「全书都排好了」是错觉
    warnings.push(`第 ${String(gap)} 章缺少章纲（生成被中断或模型漏写），可重新生成补齐`);
  }
  warnings.push(...batchEventRepeatWarnings(chapters));
  return { payload, chapters, warnings };
}
