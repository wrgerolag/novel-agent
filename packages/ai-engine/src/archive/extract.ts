/**
 * 档案抽取主流程（S1-AI-04 / PRD FR-02 v1.3）。
 *
 * 行为：
 * - 逐章调用；单章超长时按段落切成多段（同一章号）；
 * - 每段解析失败重试 `retries` 次（默认 1）；仍失败 → 整章 **failed**（不是「跳过」），
 *   **不入累计结果**（不产出脏数据），但保留收据回答「哪一章没抽出来」；
 * - 连续 `UPSTREAM_OUTAGE_CHAPTER_LIMIT` 章都撞上上游不可用类错误 → 熔断收尾（`outage`），
 *   剩下的章节不写收据，等模型服务回来后由续跑重抽；
 * - 每章产出效果收据（A-10）：attempts/items/tokens/duration/errorCode；
 * - 每次调用带输出上限（`archiveMaxTokensFor`），不传则模型能一直吐到网关掐断；
 * - 文风数值指标本地计算，不让模型编数字。
 */
'use strict';

import { finalizeStyle, mergeExtraction } from './merge';
import { parseArchiveJson } from './parse';
import { resolveTaskPrompt } from '../prompts/task-prompt';
import { ARCHIVE_SYSTEM_PROMPT, buildArchiveUserPrompt } from './prompts';
import { resolveChatSampling, type ChatSampling } from '@novel/shared-types';
import {
  EMPTY_EXTRACTION,
  type ArchiveExtraction,
  type ExtractArchiveOptions,
  type ExtractArchiveResult,
  type ExtractionChapter,
  type ExtractionOutage,
  type ExtractionStepReceipt,
} from './types';

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'E_ARCHIVE_CALL';
}

/**
 * 「上游不可用」类错误码：服务没起、被掐断、限流、空正文。
 * 它们的共同点是**换一章也一样死**——所以用来做熔断计数；
 * 而 `E_ARCHIVE_PARSE`（模型胡写）只说明这一章不行，不该把整批停掉。
 */
const UPSTREAM_OUTAGE_CODES: readonly string[] = [
  'E_UPSTREAM',
  'E_MODEL_TIMEOUT',
  'E_STREAM_TRUNCATED',
  'E_EMPTY_BODY',
  'E_RATE_LIMIT',
];

/** 连续几章撞上上游故障就熔断：2 章可能巧合，3 章是服务倒了。 */
export const UPSTREAM_OUTAGE_CHAPTER_LIMIT = 3;

export function isUpstreamOutageCode(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && UPSTREAM_OUTAGE_CODES.includes(code);
}

/**
 * 单次调用的输出上限（token）。
 * 实测本机档案链路：2517 字一章产 2033 token、2562 字一章产 3307 token（0.81–1.29 token/字），
 * 按最坏值 1.29 再留 24% 余量取 1.6。不传这个字段时输出长度完全由模型自己决定，
 * 一章能吐到超时（60 秒）而被掐断，重试再吃一遍时间——上限把「无限啰嗦」变成可预期的秒数。
 * 8192 封顶是因为再大的档案 JSON 已经超出单章信息量，只会是模型在复读。
 */
export function archiveMaxTokensFor(segmentChars: number): number {
  if (!Number.isFinite(segmentChars) || segmentChars <= 0) return 1024;
  return Math.min(8192, Math.max(1024, Math.ceil(segmentChars * 1.6)));
}

/**
 * 档案抽取的采样参数：沿用主笔的「路由参数 → `normalizeSampling`」口径，但 `think`（思考开关）缺省 `off`。
 * 网关只读 `delta.content`（正文增量），带 think 模板的模型一旦开思考，整份档案 JSON 可能全躲在思考块里——
 * 同一路由实测「正文为空 + 9916 字思考内容」，显式关思考后同一章立刻返回 1039 字可解析正文。
 * 作者在路由里显式写了 `think: 'on'` 时尊重其选择，不硬编码覆盖。
 */
export function archiveSampling(
  rawRouteParams: Readonly<Record<string, unknown> | null | undefined>,
): ChatSampling {
  return resolveChatSampling(rawRouteParams);
}

/** 按段落边界切段；单段仍超限时硬切。 */
export function splitForCalls(body: string, maxChars: number): readonly string[] {
  if (body.length <= maxChars) return [body];
  const paragraphs = body.split(/\n{2,}/u);
  const segments: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      if (current !== '') {
        segments.push(current);
        current = '';
      }
      for (let start = 0; start < paragraph.length; start += maxChars) {
        segments.push(paragraph.slice(start, start + maxChars));
      }
      continue;
    }
    if (current.length + paragraph.length + 2 > maxChars) {
      if (current !== '') segments.push(current);
      current = paragraph;
    } else {
      current = current === '' ? paragraph : `${current}\n\n${paragraph}`;
    }
  }
  if (current !== '') segments.push(current);
  return segments.length === 0 ? [body] : segments;
}

export async function extractArchive(options: ExtractArchiveOptions): Promise<ExtractArchiveResult> {
  const maxChars = options.maxCharsPerCall ?? 6_000;
  const retries = Math.max(0, options.retries ?? 1);
  const temperature = options.temperature ?? 0.2;
  // P1-5：档案抽取提示词进版本库（可回滚 / 可 A/B），库缺失回落常量。
  const archiveSystem = (await resolveTaskPrompt('T.archive_extract', ARCHIVE_SYSTEM_PROMPT)).content;
  // C6 抽样：默认 1 = 全收（行为不变）。只对「结构化抽取成功」的章收样本，
  // 与原口径一致——失败章不产脏数据。
  const styleStride = Math.max(1, options.styleSampleStride ?? 1);

  let extraction: ArchiveExtraction = EMPTY_EXTRACTION;
  const receipts: ExtractionStepReceipt[] = [];
  const skipped: number[] = [];
  let styleSamples = '';
  let aborted = false;
  let outage: ExtractionOutage | null = null;
  let outageStreak = 0;
  const outageChapters: number[] = [];

  for (const chapter of options.chapters) {
    if (await options.isAborted?.()) {
      aborted = true;
      break;
    }
    const startedAt = Date.now();
    const receiptBase = { refId: chapter.refId, chapterNo: chapter.chapterNo };
    if (chapter.body.trim() === '') {
      const receipt: ExtractionStepReceipt = {
        ...receiptBase,
        status: 'skipped',
        attempts: 0,
        characters: 0,
        relations: 0,
        world: 0,
        tokensIn: 0,
        tokensOut: 0,
        durationMs: 0,
        errorCode: 'E_ARCHIVE_EMPTY',
        summary: null,
      };
      receipts.push(receipt);
      skipped.push(chapter.chapterNo);
      await options.onStep?.(receipt);
      continue;
    }

    const segments = splitForCalls(chapter.body, maxChars);
    let chapterAcc: ArchiveExtraction = EMPTY_EXTRACTION;
    let attempts = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let errorCode: string | null = null;
    let ok = true;

    for (const segment of segments) {
      let parsed: ArchiveExtraction | null = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        attempts += 1;
        try {
          const result = await options.gateway.streamChat({
            messages: [
              { role: 'system', content: archiveSystem },
              {
                role: 'user',
                content: buildArchiveUserPrompt({
                  chapterNo: chapter.chapterNo,
                  title: chapter.title ?? null,
                  body: segment,
                }),
              },
            ],
            temperature,
            maxTokens: archiveMaxTokensFor(segment.length),
            ...(options.sampling === undefined ? {} : { sampling: options.sampling }),
          });
          tokensIn += result.usage.tokensIn;
          tokensOut += result.usage.tokensOut;
          const parsedResult = parseArchiveJson(result.text, chapter.chapterNo);
          if (parsedResult.ok) {
            parsed = parsedResult.value;
            errorCode = null;
            break;
          }
          errorCode = 'E_ARCHIVE_PARSE';
        } catch (error) {
          errorCode = codeOf(error);
        }
      }
      if (parsed === null) {
        ok = false;
        break;
      }
      chapterAcc = mergeExtraction(chapterAcc, parsed);
      if (
        parsed.style !== null &&
        styleSamples.length < 20_000 &&
        // C6 抽样：每 stride 章收 1 章的片段。stride=1 时与原行为逐字一致。
        chapter.chapterNo % styleStride === 0
      ) {
        styleSamples += `${segment.slice(0, 800)}\n\n`;
      }
    }

    if (ok) {
      extraction = mergeExtraction(extraction, chapterAcc);
    }
    const receipt: ExtractionStepReceipt = {
      ...receiptBase,
      status: ok ? 'done' : 'failed',
      attempts,
      characters: ok ? chapterAcc.characters.length : 0,
      relations: ok ? chapterAcc.relations.length : 0,
      world: ok ? chapterAcc.world.length : 0,
      tokensIn,
      tokensOut,
      durationMs: Date.now() - startedAt,
      errorCode: ok ? null : (errorCode ?? 'E_ARCHIVE_PARSE'),
      summary: ok && chapterAcc.plotSummary !== null ? chapterAcc.plotSummary : null,
    };
    receipts.push(receipt);
    await options.onStep?.(receipt);

    if (ok || !isUpstreamOutageCode(receipt.errorCode)) {
      // 抽成功、或失败原因只属于这一章（模型胡写 JSON）：熔断计数清零。
      outageStreak = 0;
      outageChapters.length = 0;
      continue;
    }
    outageStreak += 1;
    outageChapters.push(chapter.chapterNo);
    if (outageStreak >= UPSTREAM_OUTAGE_CHAPTER_LIMIT) {
      outage = { code: receipt.errorCode ?? 'E_ARCHIVE_CALL', chapters: [...outageChapters] };
      break;
    }
  }

  return {
    extraction: { ...extraction, style: finalizeStyle(extraction.style, styleSamples) },
    receipts,
    skippedChapters: skipped,
    aborted,
    outage,
  };
}

/** 便于 server 侧按章拆分参考书正文（ref_chunks 拼接）。 */
export function chaptersFromBodies(
  rows: readonly { refId: string; chapterNo: number; title: string | null; body: string }[],
): readonly ExtractionChapter[] {
  return rows.map((row) => ({
    refId: row.refId,
    chapterNo: row.chapterNo,
    title: row.title,
    body: row.body,
  }));
}
