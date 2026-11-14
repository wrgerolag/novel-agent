/**
 * 档案抽取的公开契约（S1-AI-04 / PRD FR-02 v1.3）。
 *
 * 抽取是**分章批量 + 逐章收据**的：每章一次调用、失败重试 1 次、仍失败标记 skipped
 * （不产出脏数据）。文风部分：LLM 只给可执行特征与视角；数值指标由本地
 * `computeStyleMetrics` 计算，避免模型编数字。
 */
'use strict';

import type { ChatSampling } from '@novel/shared-types';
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
  /**
   * 采样旋钮（`top_p` / 重复惩罚 / 种子 / `think` 思考开关）。
   * 不传等于「按模型默认」，而带 think 模板的模型默认开思考时正文会整段躲在思考块里
   * （网关只取 `delta.content`）——调用方应传 `archiveSampling(路由参数)`，它把 `think` 缺省为 `off`。
   */
  readonly sampling?: ChatSampling;
  /**
   * 协作式中止：每章开始前查一次。作者点「取消抽取」是要停花钱的，
   * 而一本书动辄几百章、单章一分多钟——不查就等于收据上的 `cancelled` 只是个标签，
   * 执行器照样把整批跑完。中止时**不给本章写收据**：本章仍是「没抽过」，续跑会重抽它。
   */
  readonly isAborted?: () => boolean | Promise<boolean>;
  readonly onStep?: (receipt: ExtractionStepReceipt) => void | Promise<void>;
  /**
   * C6 抽样：文风样本按 1/N 章收集（只影响 style 样本收集，不影响结构化抽取——
   * 人物/世界观漏一条就是档案缺设定；文风是统计口径，1/5 足够稳定）。
   * 1 = 全收（默认，行为不变）；>100 章时调用方传 `styleSampleStrideFor(total)` 的值。
   */
  readonly styleSampleStride?: number;
}

export interface ExtractArchiveResult {
  readonly extraction: ArchiveExtraction;
  readonly receipts: readonly ExtractionStepReceipt[];
  /** 空正文（物理没法抽）的章号；解析/调用失败不算跳过，算失败。 */
  readonly skippedChapters: readonly number[];
  /** 抽到一半被中止（作者取消）：调用方据此把运行落账为失败而不是完成。 */
  readonly aborted: boolean;
  /**
   * 上游倒了（连续多章撞上不可用类错误）：本批提前收工，剩下的章节**不写收据**，
   * 所以下次续跑会把它们重抽。不拦的话，一章 3 毫秒的失败会把整批记成「跳过」并让任务显示完成。
   */
  readonly outage: ExtractionOutage | null;
}

export interface ExtractionOutage {
  /** 触发熔断的错误码（`E_UPSTREAM` / `E_MODEL_TIMEOUT` / …）。 */
  readonly code: string;
  /** 连续撞上上游故障的章号（熔断那一刻的那一段）。 */
  readonly chapters: readonly number[];
}

export const EMPTY_EXTRACTION: ArchiveExtraction = {
  plotSummary: null,
  characters: [],
  relations: [],
  world: [],
  style: null,
};
