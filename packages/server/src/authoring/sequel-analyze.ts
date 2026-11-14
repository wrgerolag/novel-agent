import { asRecord } from '../lib/as-record';
/**
 * 续写分析（批次 C）：把"已完成的正文"变成续写能用的三本账。
 *
 * 一次运行按顺序做三件事，每件都**边做边落库**：
 *  1. 逐章梗概 → `chapter_summaries`（顺带补上生成期 `summary` 段一直缺失的写入方）；
 *  2. 前情账本 → 合并进 `works.sequel_recap_json`，并把硬事实写进 `bible_timeline`；
 *  3. 未回收线索 → `bible_foreshadows` 草稿（`origin='sequel'`、未确认）。
 *
 * 三条纪律（都是踩过的坑）：
 * - **每步立刻落库**：一本 200 章的书要跑几十分钟，中途取消/断电后必须能接着跑，
 *   所以梗概一章一写、账本一批一写、线索一批一写，不攒到最后一次性提交；
 * - **游标只前进**：`sequel_analyzed_chapter_no` 用 GREATEST 更新，重复运行不会把
 *   已经扫过的部分重新算一遍（那会重新烧钱，还可能把作者改过的账本冲掉）；
 * - **章号不许模型编**：线索的 `setChapterNo` 落在本批区间外一律丢弃（见 ai-engine 的解析）。
 */
'use strict';

import {
  SEQUEL_RECAP_BATCH_CHAPTERS,
  SEQUEL_THREADS_BATCH_CHAPTERS,
  analyzeSequelThreads,
  buildSequelRecap,
  chunkChapters,
  recapFromJson,
  type ChatGateway,
  type SequelRecap,
  type SequelStepReceipt,
} from '@novel/ai-engine';
import type { ChatSampling } from '@novel/shared-types';
import { renderTemplate } from '@novel/prompt-kit';
import type { AuthoringStore } from '@novel/storage';

/** 单次运行最多补多少章梗概（与档案抽取同一量级，避免一次跑完整本烧穿预算）。 */
export const SEQUEL_SUMMARY_BATCH = 40;
/**
 * 账本/线索一轮最多吃多少章梗概。
 *
 * 取的是**游标之后**的窗口，不是「全书前 200 章」：400 章的书第二轮要看 201–400。
 * 按前 200 章取的话，第 201 章之后的坑永远抽不出来，而界面上的「已扫 200/400」会一直卡住。
 */
export const SEQUEL_LEDGER_WINDOW = 200;

/** 单章梗概失败：章号 + 原因（原因要能摆到界面上，不能只剩一个数字）。 */
export interface SequelSummaryFailure {
  readonly chapterNo: number;
  readonly code: string;
}

/** 错误取一段可读的原因：优先错误码，其次消息前 120 字。 */
export function failureCodeOf(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code;
    return error.message.slice(0, 120);
  }
  return String(error).slice(0, 120);
}

/**
 * 本轮账本/线索该吃哪些梗概（纯规则，单测钉住）。
 *
 * 两条边界：
 * - 只吃**游标之后**的：已经算过的章不再烧一遍钱；
 * - 有章没抽出梗概就停在那之前：游标不越过这个洞，下一轮补出梗概后还能接上
 *   （越过就永远进不了账本——筛选条件只看「之后」，不会回头）。
 */
export function selectLedgerWindow<T extends { readonly chapterNo: number }>(
  rows: readonly T[],
  input: { readonly cursor: number; readonly firstFailureNo?: number | undefined },
): readonly T[] {
  const after = rows.filter((row) => row.chapterNo > input.cursor);
  // 失败章在游标之前 = 上一轮已经处理过的章，与本轮无关，不能拿它截断今天的窗口。
  if (input.firstFailureNo === undefined || input.firstFailureNo <= input.cursor) return after;
  return after.filter((row) => row.chapterNo < (input.firstFailureNo as number));
}

/** 送给梗概模型的单章正文上限：再长就按段落边界截，梗概不需要全文。 */
export const SEQUEL_SUMMARY_BODY_MAX_CHARS = 6_000;
export const SEQUEL_SUMMARY_MAX_CHARS = 90;
/** 梗概调用的输出预算：一条 ≤90 字的中文梗概，300 token 足够且能防复读。 */
export const SEQUEL_SUMMARY_MAX_TOKENS = 400;

export interface SequelAnalyzeTemplates {
  readonly summary: string;
  readonly threads: string;
  readonly recap: string;
}

export interface SequelAnalyzeDeps {
  readonly store: AuthoringStore;
  readonly gateway: ChatGateway;
  readonly templates: SequelAnalyzeTemplates;
  readonly sampling?: ChatSampling;
  /** 每次模型调用都要记账：作者要能回答"这次续写分析花了多少"。 */
  readonly recordUsage: (usage: { readonly tokensIn: number; readonly tokensOut: number }) => Promise<void>;
  readonly isAborted?: () => Promise<boolean>;
  /**
   * 进度上报（已完成的单元数，累计值）。
   *
   * 为什么要：任务的 `total_units` 按待处理章数建，不回报进度时任务中心会
   * 一路显示「0/N 已完成」，作者只能猜跑到哪了——而这是一个动辄几十分钟的任务。
   */
  readonly onProgress?: (doneUnits: number) => Promise<void>;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

export interface SequelAnalyzeOutcome {
  readonly summarized: number;
  readonly summaryFailed: number;
  /** 哪几章没抽出梗概、为什么（作者要知道是"少了哪几章、什么原因"）。 */
  readonly summaryFailures: readonly SequelSummaryFailure[];
  readonly recapBatches: number;
  /** 前情账本的失败批数：全失败要让任务判失败，部分失败也要能摆到界面上。 */
  readonly recapFailedBatches: number;
  readonly threadsBatches: number;
  readonly threadsFailedBatches: number;
  /** 本轮账本窗口用满：说明还有更多章要下一轮，不是"已经全扫完"。 */
  readonly ledgerWindowFull: boolean;
  readonly recapThroughChapterNo: number;
  readonly factsCreated: number;
  readonly factsSkipped: number;
  readonly threadsCreated: number;
  readonly threadsSkipped: number;
  readonly threadCandidates: number;
  readonly receipts: readonly SequelStepReceipt[];
  readonly aborted: boolean;
}

/**
 * 单章正文截断：优先落在段落边界，退而求其次硬切。
 *
 * 为什么截：一本 150 万字的书按整本喂是 0 条结果（窗口装不下），
 * 按 6000 字截会让梗概漏掉后半章——所以梗概只用于**判坑与账本的粗粒度输入**，
 * 真正写正文时读的是 `previous_chapter` 全文，不依赖这里。
 */
export function clipChapterBody(body: string, maxChars = SEQUEL_SUMMARY_BODY_MAX_CHARS): string {
  const text = body.trim();
  if (text.length <= maxChars) return text;
  const paragraphs = text.split(/\n{2,}/u);
  let out = '';
  for (const paragraph of paragraphs) {
    if (out.length + paragraph.length + 2 > maxChars) break;
    out = out === '' ? paragraph : `${out}\n\n${paragraph}`;
  }
  if (out.length < maxChars / 2) out = text.slice(0, maxChars);
  // 结尾也留一点：章末是钩子所在，判"这章留了什么没解释"主要看结尾
  const tail = text.slice(Math.max(0, text.length - 400));
  return `${out}\n\n（本章结尾）${tail}`;
}

/** 模型偶尔会带引号/围栏/前言，梗概只要一行——把明显的包装剥掉。 */
export function cleanSummaryText(raw: string): string {
  const firstBlock = raw.replace(/^```(?:\w*)?\s*/u, '').replace(/\s*```$/u, '').trim();
  const line = firstBlock.split('\n').find((item) => item.trim() !== '') ?? '';
  return line.trim().replace(/^[“”"'「『]+/u, '').replace(/[“”"'」』]+$/u, '').trim();
}

/**
 * 步骤 1：把还没有梗概的章逐章压成一段话，一章一写。
 *
 * 失败只让那一章没有梗概（下一轮会自动重试，因为筛选条件就是"没有梗概"），
 * 不中断整个任务——作者看到的应该是"120/200 章有梗概"，不是"任务失败"。
 */
async function summarizePass(
  deps: SequelAnalyzeDeps,
  input: { readonly workId: string; readonly workTitle: string; readonly budget: number },
): Promise<{ summarized: number; failures: SequelSummaryFailure[] }> {
  const chapters = await deps.store.listChaptersWithoutSummaries(input.workId, input.budget);
  let summarized = 0;
  const failures: SequelSummaryFailure[] = [];
  for (const chapter of chapters) {
    if ((await deps.isAborted?.()) === true) break;
    const body = clipChapterBody(chapter.body);
    if (body === '') continue;
    try {
      const result = await deps.gateway.streamChat({
        messages: [
          {
            role: 'system',
            content: renderTemplate(
              deps.templates.summary,
              {
                workTitle: input.workTitle,
                chapterNo: chapter.chapterNo,
                chapterTitle: chapter.title === null ? '' : `（${chapter.title}）`,
                body,
                maxChars: SEQUEL_SUMMARY_MAX_CHARS,
              },
              { strict: false },
            ),
          },
          { role: 'user', content: '只输出这一段梗概正文。' },
        ],
        temperature: deps.temperature ?? 0.2,
        maxTokens: deps.maxTokens ?? SEQUEL_SUMMARY_MAX_TOKENS,
        ...(deps.sampling === undefined ? {} : { sampling: deps.sampling }),
      });
      const summary = cleanSummaryText(result.text);
      if (summary === '') throw new Error('模型返回空梗概');
      await deps.store.saveChapterSummaries(input.workId, [
        { chapterNo: chapter.chapterNo, summary, wordCount: chapter.body.length },
      ]);
      summarized += 1;
      await deps.recordUsage({ tokensIn: result.usage.tokensIn, tokensOut: result.usage.tokensOut });
      await deps.onProgress?.(summarized);
    } catch (error) {
      // 单章失败只让这章暂时没梗概：下一轮筛选条件仍是"没有梗概"，会自动重试。
      // 但原因必须留下来——只报「80 章待重试」等于让作者对着一个数字猜。
      failures.push({ chapterNo: chapter.chapterNo, code: failureCodeOf(error) });
    }
  }
  return { summarized, failures };
}

/** 一条事实是否已被记过：按去空白小写的文本比对，与存储层同一口径。 */
function factKey(event: string): string {
  return event.replace(/\s+/gu, '').toLocaleLowerCase('zh-CN');
}

export async function runSequelAnalyze(
  deps: SequelAnalyzeDeps,
  input: { readonly workId: string; readonly workTitle: string; readonly summaryBudget?: number },
): Promise<SequelAnalyzeOutcome> {
  const receipts: SequelStepReceipt[] = [];
  const summary = await summarizePass(deps, {
    workId: input.workId,
    workTitle: input.workTitle,
    budget: input.summaryBudget ?? SEQUEL_SUMMARY_BATCH,
  });
  const summaryCounters = {
    summarized: summary.summarized,
    summaryFailed: summary.failures.length,
    summaryFailures: summary.failures,
  };
  if ((await deps.isAborted?.()) === true) {
    return {
      ...summaryCounters,
      recapBatches: 0,
      recapFailedBatches: 0,
      threadsBatches: 0,
      threadsFailedBatches: 0,
      ledgerWindowFull: false,
      recapThroughChapterNo: 0,
      factsCreated: 0,
      factsSkipped: 0,
      threadsCreated: 0,
      threadsSkipped: 0,
      threadCandidates: 0,
      receipts,
      aborted: true,
    };
  }

  const work = await deps.store.getWork(input.workId);
  const manuscript = await deps.store.getManuscriptSummary(input.workId);
  const startCursor = work?.sequelAnalyzedChapterNo ?? 0;
  // 只取**游标之后**的窗口：400 章的书第二轮才看得到 201–400。
  const summaryRows = await deps.store.listChapterSummaries(input.workId, {
    fromChapterNo: startCursor + 1,
    limit: SEQUEL_LEDGER_WINDOW,
  });
  const firstFailureNo = summary.failures
    .map((item) => item.chapterNo)
    .filter((no) => no > startCursor)
    .sort((a, b) => a - b)[0];
  const pending = selectLedgerWindow(summaryRows, { cursor: startCursor, firstFailureNo });
  /** 窗口用满 = 还有更多章在下一轮；界面不能把这种情况说成「已扫完」。 */
  const ledgerWindowFull = summaryRows.length >= SEQUEL_LEDGER_WINDOW;
  // 模板里的「前 N 章是已完成的正文」用真实章数，不用梗概条数：
  // 有几章没抽出梗概不代表那章不存在，报小了会让模型以为书更短、把节奏排错。
  const existingChapterCount = manuscript.chapterCount;

  // ── 步骤 2：前情账本（增量合并，每批落库一次游标 + 快照） ──
  let recap = recapFromJson(work?.sequelRecap ?? null);
  let recapBatches = 0;
  let factsCreated = 0;
  let factsSkipped = 0;
  let aborted = false;
  // 账本是**累积**的：每批的 next.facts 含前面所有批的事实。整份重发会让 skipped 每批都涨，
  // 作者看到「跳过 380 条」却不知道真正新增了哪几条——所以这里只发本批新增的那部分。
  const sentFacts = new Set<string>();
  if (pending.length > 0) {
    const built = await buildSequelRecap({
      gateway: deps.gateway,
      ...(deps.sampling === undefined ? {} : { sampling: deps.sampling }),
      maxTokens: deps.maxTokens ?? 2_000,
      temperature: deps.temperature ?? 0.2,
      workTitle: input.workTitle,
      existingChapterCount,
      template: deps.templates.recap,
      summaries: pending,
      previous: recap,
      batchSize: SEQUEL_RECAP_BATCH_CHAPTERS,
      ...(deps.isAborted === undefined ? {} : { isAborted: deps.isAborted }),
      onBatch: async (next: SequelRecap, receipt: SequelStepReceipt) => {
        recapBatches += 1;
        // 收据统一由 `built.receipts` 收口（下面那行）；这里再 push 会让每批算两次，
        // 进度条与失败批数都会翻倍。
        recap = next;
        const fresh = next.facts.filter((fact) => !sentFacts.has(factKey(fact.event)));
        for (const fact of fresh) sentFacts.add(factKey(fact.event));
        if (fresh.length > 0) {
          const written = await deps.store.createBibleTimelineFacts(
            input.workId,
            fresh.map((fact) => ({ chapterNo: fact.chapterNo, event: fact.event })),
          );
          factsCreated += written.created;
          factsSkipped += written.skipped;
        }
        await deps.store.setSequelProgress(input.workId, {
          analyzedChapterNo: receipt.chapterTo,
          recap: asRecord(next),
        });
        await deps.recordUsage({ tokensIn: receipt.tokensIn, tokensOut: receipt.tokensOut });
        // 进度 = 梗概章数 + 已跑的账本批数：任务总数在建任务时按同一口径估（见 runtime）。
        await deps.onProgress?.(summary.summarized + recapBatches);
      },
    });
    aborted = built.aborted;
    receipts.push(...built.receipts);
  }

  // ── 步骤 3：未回收线索（每批立刻落草稿，作者中途就能在线索板看到） ──
  let threadsCreated = 0;
  let threadsSkipped = 0;
  let threadCandidates = 0;
  let threadsBatchesDone = 0;
  if (!aborted && chunkChapters(pending, SEQUEL_THREADS_BATCH_CHAPTERS).length > 0) {
    const threads = await analyzeSequelThreads({
      gateway: deps.gateway,
      ...(deps.sampling === undefined ? {} : { sampling: deps.sampling }),
      maxTokens: deps.maxTokens ?? 1_200,
      temperature: deps.temperature ?? 0.35,
      workTitle: input.workTitle,
      existingChapterCount,
      template: deps.templates.threads,
      summaries: pending,
      batchSize: SEQUEL_THREADS_BATCH_CHAPTERS,
      ...(deps.isAborted === undefined ? {} : { isAborted: deps.isAborted }),
      onBatch: async (drafts, receipt) => {
        threadsBatchesDone += 1;
        threadCandidates += drafts.length;
        if (drafts.length === 0) {
          await deps.recordUsage({ tokensIn: receipt.tokensIn, tokensOut: receipt.tokensOut });
          await deps.onProgress?.(summary.summarized + recapBatches + threadsBatchesDone);
          return;
        }
        const written = await deps.store.createBibleForeshadowDrafts(
          input.workId,
          drafts.map((draft) => ({
            label: draft.label,
            setChapterNo: draft.setChapterNo,
            notes: draft.note,
            origin: 'sequel' as const,
          })),
        );
        threadsCreated += written.created;
        threadsSkipped += written.skipped;
        await deps.recordUsage({ tokensIn: receipt.tokensIn, tokensOut: receipt.tokensOut });
        await deps.onProgress?.(summary.summarized + recapBatches + threadsBatchesDone);
      },
    });
    aborted = threads.aborted || aborted;
    receipts.push(...threads.receipts);
  }

  const recapFailedBatches = receipts.filter((item) => item.step === 'recap' && item.status === 'failed').length;
  const threadsFailedBatches = receipts.filter(
    (item) => item.step === 'threads' && item.status === 'failed',
  ).length;
  return {
    ...summaryCounters,
    recapBatches,
    recapFailedBatches,
    threadsBatches: threadsBatchesDone,
    threadsFailedBatches,
    ledgerWindowFull,
    recapThroughChapterNo: recap?.throughChapterNo ?? startCursor,
    factsCreated,
    factsSkipped,
    threadsCreated,
    threadsSkipped,
    threadCandidates,
    receipts,
    aborted,
  };
}
