/**
 * 档案抽取主流程（S1-AI-04 / PRD FR-02 v1.3）。
 *
 * 行为：
 * - 逐章调用；单章超长时按段落切成多段（同一章号）；
 * - 每段解析失败重试 `retries` 次（默认 1）；仍失败 → 整章 skipped，**不入累计结果**
 *   （不产出脏数据），但保留收据回答「哪一章没抽出来」；
 * - 每章产出效果收据（A-10）：attempts/items/tokens/duration/errorCode；
 * - 文风数值指标本地计算，不让模型编数字。
 */
'use strict';

import { finalizeStyle, mergeExtraction } from './merge';
import { parseArchiveJson } from './parse';
import { ARCHIVE_SYSTEM_PROMPT, buildArchiveUserPrompt } from './prompts';
import {
  EMPTY_EXTRACTION,
  type ArchiveExtraction,
  type ExtractArchiveOptions,
  type ExtractArchiveResult,
  type ExtractionChapter,
  type ExtractionStepReceipt,
} from './types';

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'E_ARCHIVE_CALL';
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

  let extraction: ArchiveExtraction = EMPTY_EXTRACTION;
  const receipts: ExtractionStepReceipt[] = [];
  const skipped: number[] = [];
  let styleSamples = '';

  for (const chapter of options.chapters) {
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
              { role: 'system', content: ARCHIVE_SYSTEM_PROMPT },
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
      if (parsed.style !== null && styleSamples.length < 20_000) {
        styleSamples += `${segment.slice(0, 800)}\n\n`;
      }
    }

    if (ok) {
      extraction = mergeExtraction(extraction, chapterAcc);
    } else {
      skipped.push(chapter.chapterNo);
    }
    const receipt: ExtractionStepReceipt = {
      ...receiptBase,
      status: ok ? 'done' : 'skipped',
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
  }

  return {
    extraction: { ...extraction, style: finalizeStyle(extraction.style, styleSamples) },
    receipts,
    skippedChapters: skipped,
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
