/**
 * 档案抽取的公开契约（S1-AI-04 / PRD FR-02 v1.3）。
 *
 * 抽取是**分章批量 + 逐章收据**的：每章一次调用、失败重试 1 次、仍失败标记 skipped
 * （不产出脏数据）。文风部分：LLM 只给可执行特征与视角；数值指标由本地
 * `computeStyleMetrics` 计算，避免模型编数字。
 */
'use strict';

import type { ChatGateway } from '../gateway/types';

export interface ExtractedCharacter {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly role: string | null;
  readonly identity: string | null;
  readonly traits: string | null;
  readonly speech: string | null;
  readonly firstChapterNo: number | null;
  readonly confidence: number | null;
  readonly evidence: { readonly chapterNo: number; readonly quote?: string } | null;
}

export interface ExtractedRelation {
  readonly fromName: string;
  readonly relation: string;
  readonly toName: string;
  readonly confidence: number | null;
  readonly evidence: { readonly chapterNo: number; readonly quote?: string } | null;
}

export interface ExtractedWorld {
  readonly name: string;
  readonly rule: string | null;
  readonly taboo: string | null;
  readonly evidence: { readonly chapterNo: number; readonly quote?: string } | null;
}

/** 文风：LLM 产出「视角/节奏/特征/样本」，数值指标由本地计算。 */
export interface ExtractedStyle {
  readonly pov: string | null;
  readonly paragraphRhythm: string | null;
  readonly features: readonly string[];
  readonly samples: readonly string[];
  readonly metaphorDensity: number | null;
  readonly idiomDensity: number | null;
}

export interface ArchiveExtraction {
  readonly plotSummary: string | null;
  readonly characters: readonly ExtractedCharacter[];
  readonly relations: readonly ExtractedRelation[];
  readonly world: readonly ExtractedWorld[];
  readonly style: ExtractedStyle | null;
}

export interface ExtractionChapter {
  readonly refId: string;
  readonly chapterNo: number;
  readonly title?: string | null;
  readonly body: string;
}

export type ExtractionStepStatus = 'done' | 'skipped' | 'failed';

/** 逐章效果收据（A-10）：断点续跑与「哪章没抽出来」都靠它回答。 */
export interface ExtractionStepReceipt {
  readonly refId: string;
  readonly chapterNo: number;
  readonly status: ExtractionStepStatus;
  readonly attempts: number;
  readonly characters: number;
  readonly relations: number;
  readonly world: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly durationMs: number;
  readonly errorCode: string | null;
  /**
   * 本章剧情梗概（段级 `plotSummary` 拼接结果）。
   * 带它出来是为了零额外调用地回填 `ref_chapters.summary`——架构 §8.1 的
   * 「章节摘要粗召回」缺的就是这个生产者。
   */
  readonly summary: string | null;
}

export interface ExtractArchiveOptions {
  readonly gateway: ChatGateway;
  readonly chapters: readonly ExtractionChapter[];
  /** 单次调用正文上限（默认 6000 字）。 */
  readonly maxCharsPerCall?: number;
  readonly temperature?: number;
  /** 解析失败重试次数（默认 1，即最多 2 次）。 */
  readonly retries?: number;
  readonly onStep?: (receipt: ExtractionStepReceipt) => void | Promise<void>;
}

export interface ExtractArchiveResult {
  readonly extraction: ArchiveExtraction;
  readonly receipts: readonly ExtractionStepReceipt[];
  readonly skippedChapters: readonly number[];
}

export const EMPTY_EXTRACTION: ArchiveExtraction = {
  plotSummary: null,
  characters: [],
  relations: [],
  world: [],
  style: null,
};
