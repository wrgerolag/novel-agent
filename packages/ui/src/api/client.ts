/**
 * /api/v1 客户端（S1-UI-02）。
 *
 * UI 不 import 任何后端包（架构 §3.2 规则①），只经 HTTP + 本地类型描述消费。
 * dev 由 Vite proxy 转发到 127.0.0.1:7801；生产由 Electron/静态服务同源提供。
 */
'use strict';

import type { ModelSlotSelection } from '@novel/shared-types';
import { isWorkMissingResponse, reportWorkMissing } from '../lib/work-lifetime';

const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '/api/v1';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface Envelope<T> {
  readonly code: number | string;
  readonly data: T;
  readonly message: string;
  readonly detail?: unknown;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(isForm || body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: isForm ? body : JSON.stringify(body) }),
  });
  const envelope = (await response.json().catch(() => ({}))) as Partial<Envelope<T>>;
  if (!response.ok || envelope.code !== 0) {
    const message =
      typeof envelope.message === 'string' && envelope.message !== ''
        ? envelope.message
        : `HTTP ${String(response.status)}`;
    // 界面上报「作品不存在」的唯一来源是服务端这条 404；顺手把死 id 交出去，
    // 让当前作品换成库里真实存在的那本，而不是每次刷新都撞同一句报错。
    const deadWorkId = /^\/works\/([^/?#]+)/u.exec(path)?.[1];
    if (deadWorkId !== undefined && isWorkMissingResponse(response.status, message, deadWorkId)) {
      reportWorkMissing(deadWorkId);
    }
    throw new ApiError(
      typeof envelope.code === 'string' ? envelope.code : 'E_INTERNAL',
      message,
      response.status,
      envelope.detail,
    );
  }
  return envelope.data as T;
}

export interface WorkItem {
  readonly id: string;
  readonly title: string;
  readonly genre: string | null;
  readonly status: string;
  readonly targetLength: number | null;
  readonly wordCountCached: number;
  readonly chapterCountCached: number;
  readonly rowVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkList {
  readonly items: readonly WorkItem[];
  readonly nextCursor: string | null;
}

export interface WorkSettingsView {
  readonly workId: string;
  readonly refCount: number;
  readonly imitationStrength: 'light' | 'medium' | 'heavy';
  readonly autonomyMode: 'step' | 'auto_after_outline' | 'checkpoint';
  readonly autoRevise: boolean;
  readonly embeddingMode: 'local' | 'remote';
}

export interface RefItem {
  readonly id: string;
  readonly title: string;
  readonly format: string;
  readonly sizeBytes: number;
  readonly wordCount: number;
  readonly chapterCount: number;
  /** 被标为非正文（上架感言/书籍信息）而不进召回的章数。 */
  readonly excludedChapters: number;
  readonly status: 'pending' | 'parsing' | 'ready' | 'failed';
  readonly errorCode: string | null;
  readonly createdAt: string;
  /** 是否参与融合（档案抽取 + 生成期召回）；数量受设置页「参考书数量」约束。 */
  readonly participate: boolean;
}

/** 素材池里的一本：书本身 + 相对当前作品的挂载状态。 */
/** 素材池里的一本：书本身 + 是否已挂在本作品上。 */
export interface LibraryRefItem extends RefItem {
  /** 是否已挂在当前作品上。 */
  readonly attached: boolean;
  /** 全库有几部作品挂着这本书。 */
  readonly workCount: number;
}

/** 全库素材池的一本（不带作品上下文，`GET /refs`）。 */
export interface PoolRefItem {
  readonly id: string;
  readonly title: string;
  readonly format: string;
  readonly sizeBytes: number;
  readonly wordCount: number;
  readonly chapterCount: number;
  readonly excludedChapters: number;
  readonly status: 'pending' | 'parsing' | 'ready' | 'failed';
  readonly errorCode: string | null;
  readonly createdAt: string;
  /** 全库有几部作品挂着这本书。 */
  readonly workCount: number;
  /** 已生成的向量块数；status=ready 的书应当 >0。 */
  readonly vectorChunks: number;
  /** 挂着这本书的作品 id。 */
  readonly workIds: readonly string[];
  /** 库目录里的文件名（书名-哈希前8位）与完整路径：书就在本项目数据目录里，界面要能指出来。 */
  readonly fileName: string;
  readonly filePath: string;
}

export interface ArchiveStyle {
  readonly avgSentenceLen: number | null;
  readonly sentenceCv: number | null;
  readonly dialogueRatio: number | null;
  readonly pov: string | null;
  readonly paragraphRhythm: string | null;
}

export interface ArchiveCharacter {
  readonly id?: string;
  readonly name: string;
  readonly role: string | null;
  readonly identity: string | null;
  readonly traits: string | null;
}

export interface ArchiveWorld {
  readonly id?: string;
  readonly name: string;
  readonly rule: string | null;
  readonly taboo: string | null;
}

export interface ArchiveView {
  readonly id: string;
  readonly workId: string;
  /** 归属的参考书；`null` = 未按书归档（存量档案或自有稿件档案）。 */
  readonly refId: string | null;
  readonly version: number;
  readonly rowVersion: number;
  readonly sourceKind: 'reference' | 'own_manuscript';
  readonly plotSummary: string | null;
  readonly characters: readonly ArchiveCharacter[];
  readonly world: readonly ArchiveWorld[];
  readonly style: ArchiveStyle | null;
}

/** 档案页的按书切换清单（每本一条：本书的最新档案）。 */
export interface ArchiveSummary {
  readonly id: string;
  readonly refId: string | null;
  readonly refTitle: string;
  readonly version: number;
  readonly status: string;
  readonly sourceKind: 'reference' | 'own_manuscript';
  readonly updatedAt: string;
  readonly characters: number;
  readonly world: number;
  readonly samples: number;
}

export interface ChapterItem {
  readonly id: string;
  readonly workId: string;
  readonly chapterNo: number;
  readonly volumeNo: number;
  readonly title: string | null;
  readonly orderIndex: number;
  readonly status: string;
  readonly currentVersionId: string | null;
  readonly adoptedVersionId: string | null;
  readonly wordCount: number;
  readonly rowVersion: number;
  readonly updatedAt: string;
  /** 改纲后受影响章节的标记（批次 2.3 章节树红点）。后端已返回，旧声明遗漏。 */
  readonly staleAt?: string | null;
  readonly staleReason?: string | null;
  /** 绑定的章纲条目（批次 6.3 章纲对照）。 */
  readonly outlineChapterId?: string | null;
}

export interface ChapterVersionItem {
  readonly id: string;
  readonly versionNo: number;
  readonly body: string;
  readonly wordCount: number;
  readonly origin: string;
  readonly wordCountUnit?: string;
  readonly state?: string;
  readonly createdAt: string;
}

/** 批次 6.3：章节详情附带的章纲（只读快照）。 */
export interface ChapterOutlineView {
  readonly id: string;
  readonly chapterNo: number;
  readonly title: string | null;
  readonly events: unknown;
  readonly characters: unknown;
  readonly infoGain: string | null;
  readonly hook: string | null;
  readonly wordTarget: number | null;
  readonly function: string | null;
  readonly status: string;
}

export interface ChapterDetailView {
  readonly chapter: ChapterItem;
  readonly currentVersion: ChapterVersionItem | null;
  readonly meta: Record<string, unknown> | null;
  readonly outlineChapter?: ChapterOutlineView | null;
}

export interface GenerationView {
  readonly id: string;
  readonly workId: string;
  readonly chapterId: string | null;
  readonly taskId: string | null;
  readonly status: string;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly costMicro: string;
  readonly durationMs: number | null;
  readonly ttftMs: number | null;
  readonly errorCode: string | null;
  readonly usage: { tokensIn: number; tokensOut: number; costMicro: string; calls: number };
  readonly version: { id: string; versionNo: number; wordCount: number } | null;
}

export interface GenerationStreamHandlers {
  readonly onMeta?: (data: Record<string, unknown>) => void;
  readonly onToken?: (text: string, index: number) => void;
  readonly onConsistency?: (data: { open: number; issues: readonly Record<string, unknown>[] }) => void;
  readonly onStyle?: (data: Record<string, unknown>) => void;
  readonly onCost?: (data: Record<string, unknown>) => void;
  /** SSE warning（降级提示：模型切换、记忆官降级、预算软限、上下文裁剪…）。 */
  readonly onWarning?: (data: Record<string, unknown>) => void;
  /** SSE phase（S2-AI-06：记忆官/巡检官阶段状态）。 */
  readonly onPhase?: (data: Record<string, unknown>) => void;
  /** SSE audit（S2-AI-06：全书巡检结果摘要；只报不改）。 */
  readonly onAudit?: (data: Record<string, unknown>) => void;
  /** 预算告警帧（80%/100% 首次触发）。 */
  readonly onBudget?: (data: Record<string, unknown>) => void;
  readonly onDone?: (data: Record<string, unknown>) => void;
  readonly onError?: (data: { code: string; message: string; retryable: boolean; taskId?: string }) => void;
  readonly onResync?: (data: Record<string, unknown>) => void;
}


/** 提示词版本库（S2-AI-02/UI-02）。 */
export interface PromptVersionView {
  readonly id: string;
  readonly templateId: string;
  readonly versionNo: number;
  readonly content: string;
  readonly contentHash: string;
  readonly createdBy: 'user' | 'seed' | 'import';
  readonly createdAt: string;
}

export interface PromptTemplateView {
  readonly id: string;
  readonly layer: 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7';
  readonly key: string;
  readonly name: string | null;
  readonly scope: 'global' | 'work';
  readonly workId: string | null;
  readonly status: 'active' | 'archived';
  readonly currentVersionId: string | null;
  readonly currentVersion: PromptVersionView | null;
  readonly versions: readonly PromptVersionView[];
}

export interface AbTestView {
  readonly abTest: {
    readonly id: string;
    readonly chapterId: string;
    readonly versionA: string | null;
    readonly versionB: string | null;
    readonly resultAGenerationId: string | null;
    readonly resultBGenerationId: string | null;
    readonly chosen: boolean | null;
    readonly reason: string | null;
    readonly createdAt: string;
  };
  readonly a: {
    readonly generationId: string;
    readonly status: string;
    readonly versionId: string | null;
    readonly versionNo: number | null;
    readonly body: string | null;
    readonly costMicro: string;
  } | null;
  readonly b: {
    readonly generationId: string;
    readonly status: string;
    readonly versionId: string | null;
    readonly versionNo: number | null;
    readonly body: string | null;
    readonly costMicro: string;
  } | null;
  readonly promptA: { readonly id: string; readonly versionNo: number; readonly content: string } | null;
  readonly promptB: { readonly id: string; readonly versionNo: number; readonly content: string } | null;
}

export interface PipelineRoleView {
  readonly modelId: string | null;
  readonly modelName: string | null;
  readonly ready: boolean;
  readonly missingCapabilities: readonly string[];
}

/** 多模型流水线配置（S2-AI-06；FR-22）。 */
export interface PipelineView {
  readonly config: {
    readonly roles: Record<'memory' | 'writer' | 'auditor', string | null>;
    readonly mode: 'per_chapter' | 'checkpoint';
    readonly checkpointEvery: number;
    readonly auditEvery: number;
    readonly postAudit: boolean;
    readonly memoryCostCapMicro: string;
  };
  readonly roles: Record<'memory' | 'writer' | 'auditor', PipelineRoleView>;
  readonly warnings: readonly string[];
  readonly memoryInterval: number;
  readonly auditInterval: number;
}

export interface MemoryFileView {
  /** 脱敏后的 file-id（首尾各 4 位）；未上传为 null。 */
  readonly fileId: string | null;
  readonly contentHash: string | null;
  readonly uploadedAt: string | null;
  readonly stale: boolean;
  readonly lastError: string | null;
  readonly orphanFileIds: readonly string[];
  readonly sizeBytes?: number;
}

export interface AuditStartView {
  readonly auditId: string;
  readonly taskId: string;
  readonly status: string;
}

export interface AuditDetailView {
  readonly audit: {
    readonly id: string;
    readonly workId: string;
    readonly taskId: string | null;
    readonly status: 'queued' | 'running' | 'completed' | 'skipped' | 'failed';
    readonly scope: 'fullbook';
    readonly fromChapter: number | null;
    readonly toChapter: number | null;
    readonly issueCount: number;
    readonly constraintBundleHash: string | null;
    readonly crossChapterRefs: readonly number[];
    readonly summary: string | null;
    readonly modelName: string | null;
    readonly costMicro: string;
    readonly durationMs: number | null;
    readonly errorCode: string | null;
    readonly createdAt: string;
    readonly finishedAt: string | null;
  };
  readonly issues: readonly ConsistencyIssueView[];
}

export interface AuditRunView {
  readonly ran: boolean;
  readonly status: 'completed' | 'skipped';
  readonly skippedReason?: string;
  readonly issueCount: number;
  readonly summary: string | null;
  readonly modelName: string | null;
  readonly costMicro: string;
  readonly durationMs: number;
  readonly fromChapter: number;
  readonly toChapter: number;
}

export interface ConsistencyIssueView {
  readonly id: string;
  readonly chapterId: string | null;
  readonly versionId: string | null;
  readonly dimension: string;
  readonly severity: string;
  readonly quote: string | null;
  readonly evidence: Record<string, unknown>;
  readonly status: string;
  readonly detector: string;
  readonly detectorVersion: string | null;
  readonly createdAt: string;
}

export interface AiStyleEvidenceView {
  readonly kind: string;
  readonly label: string;
  readonly quote: string;
  readonly suggestion: string;
  readonly metric: {
    readonly observed: number;
    readonly baselineMedian: number;
    readonly percentile: number;
    readonly contribution: number;
  };
}

export interface AiStyleReportView {
  readonly version: string;
  readonly score: number;
  readonly band: 'low' | 'watch' | 'high' | 'very_high';
  readonly confidence: 'low' | 'medium' | 'high';
  readonly calibration?: {
    readonly method: string;
    readonly corpusHash: string;
    readonly sampleCount: number;
  };
  readonly profile: Record<string, number>;
  readonly evidence: readonly AiStyleEvidenceView[];
  readonly warnings: readonly string[];
}

export interface AiStyleResponse {
  readonly status: 'completed' | 'skipped' | 'not_computed';
  readonly reason?: string;
  readonly report?: AiStyleReportView | null;
}

/** 混合检索（#51）命中的单条结果：参考片段 / 设定条目 / 素材。 */
export interface SearchItemView {
  readonly kind: 'ref' | 'bible' | 'material' | string;
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly score: number | null;
  readonly source: Record<string, unknown>;
}

export interface SearchResponse {
  readonly items: readonly SearchItemView[];
  readonly degraded: boolean;
  readonly routes: Record<string, unknown>;
}

export interface BibleCharacterView {
  readonly id: string;
  readonly name: string;
  readonly role: string | null;
  readonly identity: string | null;
  readonly appearance: string | null;
  readonly speech: string | null;
  readonly relations: unknown;
  readonly notes: string | null;
}

export interface BibleWorldView {
  readonly id: string;
  readonly name: string;
  readonly rule: string | null;
  readonly taboo: string | null;
}

export interface BibleTimelineView {
  readonly id: string;
  readonly label: string;
  readonly storyTime: string | null;
  readonly chapterNo: number | null;
  readonly event: string | null;
  readonly characters: readonly string[] | null;
}

/** 伏笔（#17；作家视角批次 1：线索板需要完整字段判断「逾期未回收」）。 */
export interface BibleForeshadowView {
  readonly id: string;
  readonly label: string;
  /** 埋设章节号。 */
  readonly setChapterNo: number | null;
  /** 计划回收章节号；小于已完成章节数且 status=open 即为逾期。 */
  readonly plannedPayoffChapterNo: number | null;
  readonly status: 'open' | 'settled' | 'abandoned';
  readonly notes: string | null;
}

export interface BibleView {
  readonly id: string;
  readonly workId: string;
  readonly version: number;
  readonly characters: readonly BibleCharacterView[];
  readonly world: readonly BibleWorldView[];
  readonly timeline: readonly BibleTimelineView[];
  readonly foreshadows: readonly BibleForeshadowView[];
}

export type BibleEntityKind = 'characters' | 'world' | 'timeline' | 'foreshadows';

/** 灵感素材（#48；S3-UI-02 / FR-20）。 */
export interface MaterialView {
  readonly id: string;
  readonly workId: string;
  readonly kind: 'snippet' | 'synopsis' | 'idea' | 'excerpt';
  readonly title: string | null;
  readonly content: string;
  readonly tags: readonly string[];
  readonly source: { readonly from?: string; readonly refId?: string } | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MaterialInput {
  readonly kind: MaterialView['kind'];
  readonly content: string;
  readonly title?: string;
  readonly tags?: readonly string[];
  readonly source?: Record<string, unknown>;
}

export interface ExportScopeView {
  readonly scope: 'all' | 'volume' | 'range';
  readonly volumeNo?: number;
  readonly fromChapter?: number;
  readonly toChapter?: number;
}

export interface ExportView {
  readonly id: string;
  readonly workId: string;
  readonly format: 'txt' | 'docx' | 'epub';
  readonly status: 'queued' | 'running' | 'completed' | 'failed';
  readonly progress: number;
  readonly fileName: string | null;
  readonly sizeBytes: number | null;
  readonly wordCount: number;
  readonly errorCode: string | null;
}

export interface OutlineView {
  readonly id: string;
  readonly workId: string;
  readonly level: 'L0' | 'L1' | 'L2';
  readonly version: number;
  readonly status: 'draft' | 'confirmed' | 'superseded' | 'invalidated';
  readonly parentId: string | null;
  readonly payload: Record<string, unknown> | null;
  readonly confirmedAt: string | null;
  readonly invalidatedReason: string | null;
}

export interface OutlineChapterView {
  readonly id: string;
  readonly chapterNo: number;
  readonly title: string | null;
  readonly events: unknown;
  readonly hook: string | null;
  /** 章纲的信息增量与目标字数：章节树摘要与专注模式目标条复用（批次 2）。 */
  readonly infoGain?: string | null;
  readonly wordTarget?: number | null;
  /** 章功能（批次 3.1/6.3 合并面板用）。 */
  readonly function?: string | null;
}

export interface OutlineDetailView extends OutlineView {
  readonly chapters: readonly OutlineChapterView[];
}

export interface OutlineCandidateChapterView {
  readonly chapterNo: number;
  readonly title?: string | null;
  readonly events?: unknown;
  readonly characters?: unknown;
  readonly infoGain?: string | null;
  readonly hook?: string | null;
  readonly function?: string | null;
  readonly wordTarget?: number | null;
}

export interface OutlineCandidateView {
  readonly ordinal: number;
  readonly angle: string;
  readonly angleDirective: string;
  readonly payload: Record<string, unknown> | null;
  readonly chapters: readonly OutlineCandidateChapterView[];
}

export interface OutlineCandidateBatchView {
  readonly id: string;
  readonly workId: string;
  readonly level: 'L0' | 'L1' | 'L2';
  readonly kind: 'generate' | 'refine' | 'expand';
  readonly parentOutlineId: string | null;
  readonly baseOutlineId: string | null;
  readonly prompt: string;
  readonly source: Record<string, unknown>;
  readonly candidates: readonly OutlineCandidateView[];
  readonly status: 'proposed' | 'selected' | 'expired';
  readonly selectedOrdinal: number | null;
  readonly outlineId: string | null;
  /**
   * 生成本批的任务号（迁移 0038 起服务端回填）。
   * 面板靠它在切页/整页刷新后接回「生成中」，并在失败时把原因显示出来。
   */
  readonly taskId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskView {
  readonly id: string;
  readonly type: string;
  readonly status: string;
  readonly doneUnits: number;
  readonly totalUnits: number;
  readonly currentUnit?: string | null;
  /** S2-UI-03：任务卡展示（当前章/已完成字数/ETA）。 */
  readonly currentChapterNo?: number | null;
  readonly wordsDone?: number;
  readonly remainingUnits?: number;
  readonly etaMs?: number | null;
  readonly etaReliable?: boolean;
  readonly errorCode: string | null;
  readonly errorMessageJson: Record<string, unknown> | null;
  readonly startedAt?: string | null;
  readonly pausedAt?: string | null;
}

export interface TaskDetailView {
  readonly task: TaskView;
  readonly steps: readonly unknown[];
}

/** 待合并修订稿（PRD FR-08）。 */
export interface PendingRevisionView {
  readonly id: string;
  readonly versionNo: number;
  readonly body: string;
  readonly wordCount: number;
  readonly wordCountUnit?: string;
  readonly origin: string;
  readonly generationId: string | null;
  readonly createdAt: string;
  readonly baseVersionId: string | null;
}

export interface ReviewSnapshotItemView {
  readonly issueId?: string;
  readonly dimension?: string;
  readonly severity?: string;
  readonly description: string;
  readonly decision: 'apply' | 'ignore' | 'waive';
  readonly origin: 'ai' | 'author';
}

export interface ReviewSnapshotView {
  readonly id: string;
  readonly chapterId: string;
  readonly sourceVersionId: string;
  readonly sourceReviewIds: readonly string[];
  readonly items: readonly ReviewSnapshotItemView[];
  readonly guidance: string | null;
  readonly createdAt: string;
}

/** 预算视图（S2-API-02）：微元用字符串，避免 JSON 精度问题。 */
export interface BudgetView {
  readonly hasBudget: boolean;
  readonly limitMicro: string;
  readonly usedMicro: string;
  readonly pct: number;
  readonly level: 'ok' | 'warn80' | 'warn100';
  readonly action: 'warn' | 'pause';
  readonly blockNew: boolean;
  readonly alert80Sent: boolean;
  readonly alert100Sent: boolean;
}

/** 用量聚合（成本看板数据源；与预算同一算法）。 */
export interface UsageTotalsView {
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cacheHitTokens: number;
  readonly cacheMissTokens: number;
  readonly costMicro: string;
  readonly calls: number;
}

export interface UsageView {
  readonly totals: UsageTotalsView;
  readonly byRole: readonly (UsageTotalsView & {
    readonly role: 'memory' | 'writer' | 'auditor' | 'embedding';
  })[];
  readonly byModel: readonly (UsageTotalsView & {
    readonly modelId: string | null;
    readonly modelName: string | null;
  })[];
  readonly budget: BudgetView;
  /** 缓存命中节省（微元，字符串；与 byModel 同源计算）。 */
  readonly cacheSavingsMicro?: string;
}

/** 统计看板（S2-UI-01）：7 项指标 + 用量快照（与 getUsage 同一算法）。 */
export interface StatsView {
  readonly range: { readonly from: string | null; readonly to: string | null; readonly volumeNo: number | null };
  readonly content: {
    readonly chapterCount: number;
    readonly wordCount: number;
    readonly aiCharCount: number;
    readonly humanEditChars: number;
    readonly humanEditRatio: number;
  };
  readonly duration: { readonly generations: number; readonly avgDurationMs: number | null };
  readonly style: {
    readonly clicheDensityAvg: number;
    readonly trend: readonly {
      readonly chapterNo: number;
      readonly charCount: number;
      readonly negativeHits: number;
      readonly clicheDensity: number;
      readonly createdAt: string;
    }[];
  };
  readonly byVolume: readonly { readonly volumeNo: number; readonly chapterCount: number; readonly wordCount: number }[];
  readonly usage: UsageView;
}

/** 写作日报（批次 2.4 今日目标条）：今日净增字数与连续天数，来自 chapter_versions 聚合。 */
export interface WritingDailyView {
  readonly points: readonly { readonly date: string; readonly words: number }[];
  readonly todayWords: number;
  readonly streakDays: number;
}

/** 过程仪表（批次 4）：时速/卡文/修改率/完稿预测原料。 */
export interface ProcessMetricsView {
  readonly daily: readonly { readonly date: string; readonly words: number }[];
  readonly hours: readonly { readonly hour: number; readonly words: number }[];
  readonly chapters: readonly {
    readonly chapterNo: number;
    readonly title: string | null;
    readonly wordCount: number;
    readonly status: string;
    readonly generations: number;
    readonly versions: number;
    readonly firstAt: string | null;
    readonly lastAt: string | null;
  }[];
  readonly editRatio: readonly { readonly chapterNo: number; readonly ratio: number; readonly at: string }[];
  readonly targetLength: number | null;
  readonly writtenWords: number;
}

/** 局部建议（批次 5）：候选不入版本，采纳才写正文。 */
export interface SuggestView {
  readonly mode: 'next_beats' | 'rewrite_dialogue' | 'add_action';
  readonly items: readonly string[];
  readonly durationMs: number;
}

/** 确定性校对（批次 6.1）：零 token，结果落 style_findings。 */
export interface ProofreadItem {
  readonly id: string;
  readonly kind: string;
  readonly severity: string;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly quote: string;
  readonly suggestion: string | null;
  readonly status: string;
}

export interface ProofreadView {
  readonly detectorVersion: string;
  readonly scannedChars: number;
  readonly petPhrases: readonly string[];
  readonly inserted: number;
  readonly items: readonly ProofreadItem[];
}

/** 全文受控替换（批次 6.2）。 */
export interface ReplacementMatch {
  readonly start: number;
  readonly end: number;
  readonly context: string;
}

export interface ReplacementPreviewView {
  readonly query: string;
  readonly items: readonly ReplacementMatch[];
  readonly total: number;
  readonly truncated: boolean;
}

/** 设定实体 → 章节反查（批次 6.4）。 */
export interface EntityImpactView {
  readonly items: readonly {
    readonly id: string;
    readonly chapters: readonly {
      readonly chapterNo: number;
      readonly title: string | null;
      readonly sources: readonly ('body' | 'outline')[];
    }[];
  }[];
}

/** 通读模式（批次 7.2）：当前版本正文分页。 */
export interface ManuscriptChapterView {
  readonly chapterNo: number;
  readonly volumeNo: number;
  readonly title: string | null;
  readonly status: string;
  readonly wordCount: number;
  readonly body: string;
}

/** 续写（3.3 消费端）：结果只用于预览插入，不入版本。 */
export interface ContinuationView {
  readonly text: string;
  readonly wordTarget: number;
  readonly durationMs: number;
}

/** 备份账本（批次 7 补漏：设置页可见可操作）。 */
export interface BackupView {
  readonly id: string;
  readonly kind: 'manual' | 'daily' | 'pre_upgrade' | 'pre_delete' | string;
  readonly path: string;
  readonly sizeBytes: number | null;
  readonly schemaVersion: number;
  readonly encrypted: boolean;
  readonly sha256: string | null;
  readonly createdAt: string;
}

/** 任务路由（S2-API-02）。 */
export interface ModelRouteView {
  readonly taskType: string;
  readonly label: string;
  readonly primaryModelId: string | null;
  readonly primary: {
    readonly id: string;
    readonly provider: string;
    readonly modelName: string;
    readonly mode: string;
    readonly status: string;
  } | null;
  readonly fallbackModelIds: readonly string[];
  readonly fallbacks: readonly {
    readonly id: string;
    readonly provider: string;
    readonly modelName: string;
    readonly mode: string;
    readonly status: string;
  }[];
  readonly params: Record<string, unknown> | null;
  readonly configured: boolean;
}

export interface PriceView {
  readonly modelName: string;
  readonly currency: string;
  readonly inputPer1mMicro: string;
  readonly outputPer1mMicro: string;
  readonly cacheHitInputPer1mMicro: string | null;
  readonly peakMultiplier: number | null;
  readonly windows: readonly {
    readonly days?: readonly number[];
    readonly start: string;
    readonly end: string;
    readonly multiplier: number;
  }[];
  readonly effectiveFrom: string;
}

/** 模型配置（S2-API-01）：响应永不含 Key 明文。 */
export interface ModelConfigView {
  readonly id: string;
  readonly mode: 'byok' | 'platform';
  readonly provider: string;
  readonly kind: 'chat' | 'embedding' | 'rerank';
  readonly modelName: string;
  readonly baseUrl: string | null;
  readonly keyLast4: string | null;
  readonly hasKey: boolean;
  readonly capabilities: Record<string, unknown> | null;
  readonly status: 'unverified' | 'verified' | 'disabled';
  readonly priority: number;
}

/** 五槽“模型编制”中的一个槽位（GET/PUT /model-slots）。 */
export interface ModelSlotModelView {
  readonly id: string;
  readonly mode: string;
  readonly provider: string;
  readonly kind: string;
  readonly modelName: string;
  readonly baseUrl: string | null;
  readonly capabilities: Record<string, unknown> | null;
  readonly status: string;
  /** capabilities.local 存在 = 由桌面端托管的本地模型。 */
  readonly local: boolean;
  readonly requiredCapabilities: readonly string[];
  readonly missingCapabilities: readonly string[];
  readonly ready: boolean;
}

export interface ModelSlotsView {
  readonly slots: Readonly<Record<'writer' | 'auditor' | 'memory' | 'embedding' | 'rerank', ModelSlotModelView | null>>;
  /** 槽位是否已经显式保存过（用于区分“从未配置”和“主动解绑”）。 */
  readonly configured?: Readonly<Record<string, boolean>>;
}

export interface RecoveryCandidateView {
  readonly id: string;
  readonly chapterId: string;
  readonly generationId: string | null;
  readonly kind: 'draft' | 'batch';
  readonly partialText: string;
  readonly baseVersionId: string | null;
  readonly status: 'open' | 'resumed' | 'discarded';
  readonly createdAt: string;
}

/** 档案抽取运行（S1-AI-04）。 */
export interface ExtractionRunView {
  readonly id: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly totalChapters: number;
  readonly doneChapters: number;
  readonly skippedChapters: number;
  readonly errorCode: string | null;
}

export interface ExtractionStepView {
  readonly id: string;
  readonly chapterNo: number;
  readonly status: string;
  readonly attempt: number;
  readonly items: Record<string, unknown> | null;
  readonly errorCode: string | null;
}

/** 待确认实体（审批后才进设定圣经）。 */
export interface EntityProposalView {
  readonly id: string;
  /** 来源参考书；`null` = 自有稿件抽取。 */
  readonly refId: string | null;
  readonly kind: 'character' | 'world';
  readonly name: string;
  readonly payload: Record<string, unknown>;
  readonly status: 'pending' | 'approved' | 'rejected';
}

/** 改纲提案里的一条章纲（只声明界面要显示的字段）。 */
export interface OutlineChangeChapterView {
  readonly chapterNo: number;
  readonly title: string | null;
  readonly hook: string | null;
  readonly infoGain: string | null;
  readonly function: string | null;
  readonly wordTarget: number | null;
}

/**
 * 改纲提案（契约 #44 / FR-06.4）。
 *
 * `original` 是**采纳基线**：服务端会拿它跟当前章纲比对，不一致就拒绝采纳，
 * 所以界面把它显示出来——作者看得见「提案是针对哪一版纲提的」才谈得上确认。
 */
export interface OutlineChangeView {
  readonly id: string;
  readonly proposedAtChapter: number | null;
  readonly original: readonly OutlineChangeChapterView[];
  readonly proposed: readonly OutlineChangeChapterView[];
  readonly affectedFromChapter: number;
  readonly affectedToChapter: number;
  readonly status: 'pending' | 'accepted' | 'rejected' | 'partial';
  readonly applied: readonly OutlineChangeChapterView[] | null;
  readonly outlineId: string | null;
}

export interface ImportView {
  readonly id: string;
  readonly workId: string;
  readonly fileName: string;
  readonly status: 'pending' | 'parsing' | 'ready' | 'failed';
  readonly detectedChapters: number;
  readonly wordCount: number;
  readonly strategy: string | null;
  readonly chapters: readonly ImportChapter[];
  readonly errorCode: string | null;
  readonly committedAt: string | null;
}

export interface ImportChapter {
  readonly no: number;
  readonly title: string;
  readonly charStart: number;
  readonly charEnd: number;
  readonly wordCount: number;
}

export interface ConsistencyIssue {
  readonly id: string;
  readonly chapterId: string;
  readonly dimension: string;
  readonly severity: string;
  readonly quote: string;
  readonly evidence: Record<string, unknown>;
}

export interface ClarifyResult {
  readonly questions?: readonly string[];
  readonly proposal?: Record<string, unknown>;
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}

export const api = {
  listWorks(params: { status?: string; q?: string; includeArchived?: boolean; limit?: number } = {}): Promise<WorkList> {
    return request('GET', `/works${query(params)}`);
  },
  createWork(input: { title: string; genre?: string; targetLength?: number }): Promise<{ work: WorkItem; settings: unknown }> {
    return request('POST', '/works', {
      title: input.title,
      ...(input.genre === undefined ? {} : { genre: input.genre }),
      ...(input.targetLength === undefined ? {} : { target_length: input.targetLength }),
    });
  },
  getWork(id: string): Promise<WorkItem> {
    return request('GET', `/works/${id}`);
  },
  async listAllChapters(workId: string): Promise<readonly ChapterItem[]> {
    const items: ChapterItem[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: readonly ChapterItem[]; nextCursor: string | null } = await request(
        'GET',
        `/works/${workId}/chapters?limit=200${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
      );
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return items;
  },
  getChapter(id: string): Promise<ChapterDetailView> {
    return request('GET', `/chapters/${id}`);
  },
  saveChapterVersion(chapterId: string, body: string): Promise<{ version: ChapterVersionItem; chapter: ChapterItem }> {
    return request('POST', `/chapters/${chapterId}/versions`, { body, origin: 'human' });
  },
  startGeneration(chapterId: string, idempotencyKey: string): Promise<{
    generationId: string;
    taskId: string;
    deduped: boolean;
  }> {
    return request('POST', `/chapters/${chapterId}/generations`, { kind: 'chapter' }, {
      'idempotency-key': idempotencyKey,
    });
  },
  regenerate(chapterId: string): Promise<{ generationId: string; taskId: string; deduped: boolean }> {
    return request('POST', `/chapters/${chapterId}/regenerate`, {});
  },
  adopt(chapterId: string, versionId?: string): Promise<ChapterItem> {
    return request('POST', `/chapters/${chapterId}/adopt`, versionId === undefined ? {} : { versionId });
  },
  getGeneration(id: string): Promise<GenerationView> {
    return request('GET', `/generations/${id}`);
  },
  pauseTask(id: string): Promise<Record<string, unknown>> {
    return request('POST', `/tasks/${id}/pause`);
  },
  resumeTask(id: string): Promise<Record<string, unknown>> {
    return request('POST', `/tasks/${id}/resume`);
  },
  controlTask(id: string, action: 'pause' | 'resume' | 'cancel' | 'retry' | 'rollback', body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return request('POST', `/tasks/${id}/${action}`, body);
  },
  listTasks(workId: string): Promise<{ items: readonly TaskView[]; nextCursor: string | null }> {
    return request('GET', `/tasks?workId=${encodeURIComponent(workId)}&limit=20`);
  },
  cancelTask(id: string): Promise<Record<string, unknown>> {
    return request('POST', `/tasks/${id}/cancel`);
  },

  // ── 确认层（PRD v1.3） ────────────────────────────────────────────────
  listPendingRevisions(chapterId: string): Promise<{ items: readonly PendingRevisionView[] }> {
    return request('GET', `/chapters/${chapterId}/revisions`);
  },
  mergeRevision(
    chapterId: string,
    versionId: string,
    body: string,
  ): Promise<{ version: ChapterVersionItem; chapter: ChapterItem }> {
    return request('POST', `/chapters/${chapterId}/revisions/${versionId}/merge`, { body });
  },
  discardRevision(chapterId: string, versionId: string): Promise<Record<string, unknown>> {
    return request('POST', `/chapters/${chapterId}/revisions/${versionId}/discard`, {});
  },
  createReviewSnapshot(
    chapterId: string,
    input: {
      versionId: string;
      sourceReviewIds: readonly string[];
      items: readonly ReviewSnapshotItemView[];
      guidance?: string;
    },
  ): Promise<ReviewSnapshotView> {
    return request('POST', `/chapters/${chapterId}/review-snapshots`, input);
  },
  listReviewSnapshots(chapterId: string): Promise<{ items: readonly ReviewSnapshotView[] }> {
    return request('GET', `/chapters/${chapterId}/review-snapshots`);
  },
  listRecoveryCandidates(workId: string): Promise<{ items: readonly RecoveryCandidateView[] }> {
    return request('GET', `/works/${workId}/recovery-candidates`);
  },
  resolveRecoveryCandidate(id: string, action: 'resume' | 'discard'): Promise<RecoveryCandidateView> {
    return request('POST', `/recovery-candidates/${id}/${action}`, {});
  },
  listModels(): Promise<{ items: readonly ModelConfigView[] }> {
    return request('GET', '/models');
  },
  saveModel(input: {
    mode: 'byok' | 'platform';
    provider: string;
    kind: 'chat' | 'embedding' | 'rerank';
    modelName: string;
    baseUrl?: string;
    key?: string;
    capabilities?: Record<string, unknown>;
    priority?: number;
  }): Promise<ModelConfigView> {
    return request('POST', '/models', input);
  },
  testModelById(id: string): Promise<ModelConfigView & { ok: boolean; latencyMs: number; fileReference?: { ok: boolean; error?: string } | null }> {
    return request('POST', `/models/${id}/test`, {});
  },
  deleteModel(id: string): Promise<{ deleted: true }> {
    return request('DELETE', `/models/${id}`);
  },

  // ── 预算 / 用量 / 任务路由 / 价目表（S2-API-02） ──────────────────────
  getBudget(workId: string): Promise<BudgetView> {
    return request('GET', `/works/${workId}/budget`);
  },
  putBudget(
    workId: string,
    input: { limitMicro?: string; limitYuan?: number; action: 'warn' | 'pause' },
  ): Promise<BudgetView> {
    return request('PUT', `/works/${workId}/budget`, input);
  },
  getStats(
    workId: string,
    params: { volumeNo?: number; from?: string; to?: string } = {},
  ): Promise<StatsView> {
    return request('GET', `/works/${workId}/stats${query(params)}`);
  },
  getWritingDaily(workId: string, days = 30): Promise<WritingDailyView> {
    return request('GET', `/works/${workId}/writing-daily?days=${String(days)}`);
  },
  getProcessMetrics(
    workId: string,
    params: { days?: number; volumeNo?: number } = {},
  ): Promise<ProcessMetricsView> {
    return request('GET', `/works/${workId}/process-metrics${query(params)}`);
  },
  suggestSegment(
    chapterId: string,
    input: { mode: SuggestView['mode']; selection: string; context?: string },
  ): Promise<SuggestView> {
    return request('POST', `/chapters/${chapterId}/suggestions`, input);
  },
  continueScene(
    chapterId: string,
    input: { tail?: string; summary?: string; sceneChange?: string; nextBeat?: string; wordTarget?: number },
  ): Promise<ContinuationView> {
    return request('POST', `/chapters/${chapterId}/continuation`, input);
  },
  proofreadChapter(chapterId: string): Promise<ProofreadView> {
    return request('POST', `/chapters/${chapterId}/proofread`);
  },
  previewReplacements(chapterId: string, queryText: string): Promise<ReplacementPreviewView> {
    return request('POST', `/chapters/${chapterId}/replacements/preview`, { query: queryText });
  },
  applyReplacements(
    chapterId: string,
    input: { query: string; replacement: string; spans: readonly { start: number; end: number }[] },
  ): Promise<{ readonly replaced: number; readonly version: { readonly versionNo: number; readonly body: string } | null }> {
    return request('POST', `/chapters/${chapterId}/replacements/apply`, input);
  },
  ignoreStyleFinding(id: string, reason: string): Promise<unknown> {
    return request('POST', `/style-findings/${id}/feedback`, { status: 'ignored', reason });
  },
  getEntityImpact(
    workId: string,
    entities: readonly { readonly id: string; readonly name: string }[],
  ): Promise<EntityImpactView> {
    return request('POST', `/works/${workId}/entity-impact`, { entities });
  },
  markEntityImpactStale(
    workId: string,
    entities: readonly { readonly id: string; readonly name: string }[],
  ): Promise<{ marked: number }> {
    return request('POST', `/works/${workId}/entity-impact/mark-stale`, { entities });
  },
  getManuscript(
    workId: string,
    params: { fromChapterNo?: number; limit?: number } = {},
  ): Promise<{ items: readonly ManuscriptChapterView[]; nextFromChapterNo: number | null }> {
    const search = new URLSearchParams();
    if (params.fromChapterNo !== undefined) search.set('fromChapterNo', String(params.fromChapterNo));
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    const query = search.toString();
    return request('GET', `/works/${workId}/manuscript${query === '' ? '' : `?${query}`}`);
  },
  getUsage(workId: string, range?: { from?: string; to?: string }): Promise<UsageView> {
    const query = range === undefined
      ? ''
      : `?${new URLSearchParams({
          ...(range.from === undefined ? {} : { from: range.from }),
          ...(range.to === undefined ? {} : { to: range.to }),
        }).toString()}`;
    return request('GET', `/works/${workId}/usage${query}`);
  },
  listModelRoutes(): Promise<{ items: readonly ModelRouteView[] }> {
    return request('GET', '/models/routes');
  },
  saveModelRoute(input: {
    taskType: string;
    primaryModelId: string | null;
    fallbackModelIds?: readonly string[];
    params?: Record<string, unknown>;
  }): Promise<ModelRouteView> {
    return request('PUT', '/models/routes', input);
  },
  getModelSlots(): Promise<ModelSlotsView> {
    return request('GET', '/model-slots');
  },
  saveModelSlots(input: ModelSlotSelection): Promise<ModelSlotsView> {
    return request('PUT', '/model-slots', input);
  },
  getPipeline(workId: string): Promise<PipelineView> {
    return request('GET', `/works/${workId}/pipeline`);
  },
  putPipeline(
    workId: string,
    input: {
      roles?: { memory?: string | null; writer?: string | null; auditor?: string | null };
      mode?: 'per_chapter' | 'checkpoint';
      checkpointEvery?: number;
      auditEvery?: number;
      postAudit?: boolean;
      memoryCostCapYuan?: number;
    },
  ): Promise<PipelineView> {
    return request('PUT', `/works/${workId}/pipeline`, input);
  },
  getMemoryFile(workId: string): Promise<MemoryFileView> {
    return request('GET', `/works/${workId}/memory`);
  },
  refreshMemoryFile(workId: string): Promise<{ taskId: string; deduped: boolean; contentHash: string }> {
    return request('POST', `/works/${workId}/memory/refresh`, {});
  },
  deleteMemoryFile(workId: string): Promise<{ deleted: true; orphans: readonly string[] }> {
    return request('DELETE', `/works/${workId}/memory/file`);
  },
  startAudit(
    workId: string,
    input: { fromChapter: number; toChapter: number; scope?: 'fullbook' },
  ): Promise<AuditStartView> {
    return request('POST', `/works/${workId}/audits`, input);
  },
  getAudit(workId: string, auditId: string): Promise<AuditDetailView> {
    return request('GET', `/audits/${auditId}?work_id=${encodeURIComponent(workId)}`);
  },
  listConsistencyIssues(
    workId: string,
    params: { detector?: string; status?: string; limit?: number } = {},
  ): Promise<{ items: readonly ConsistencyIssueView[] }> {
    return request('GET', `/works/${workId}/consistency-issues${query(params)}`);
  },
  listPrices(): Promise<{ items: readonly PriceView[] }> {
    return request('GET', '/models/prices');
  },
  savePrice(input: {
    modelName: string;
    inputPer1mMicro: string;
    outputPer1mMicro: string;
    cacheHitInputPer1mMicro?: string;
    peakMultiplier?: number;
    windows?: readonly { days?: readonly number[]; start: string; end: string; multiplier: number }[];
    effectiveFrom?: string;
  }): Promise<PriceView> {
    return request('PUT', '/models/prices', input);
  },

  createExport(workId: string, input: { format: 'txt' | 'docx' | 'epub' | 'print'; scope: ExportScopeView }): Promise<{ exportId: string; status: string; progress: number }> {
    return request('POST', `/works/${workId}/export`, input);
  },
  getExport(id: string): Promise<ExportView> {
    return request('GET', `/exports/${id}`);
  },
  exportDownloadUrl(id: string): string {
    return `${API_BASE}/exports/${id}/download`;
  },
  /** 可读全量导出（批次 7.4）：JSON + Markdown 结构包，直接下载。 */
  readableExportUrl(workId: string, options: { allVersions?: boolean } = {}): string {
    const suffix = options.allVersions === true ? '?allVersions=1' : '';
    return `${API_BASE}/works/${workId}/readable-export${suffix}`;
  },
  setArchived(id: string, archived: boolean): Promise<WorkItem> {
    return request('POST', `/works/${id}/${archived ? 'archive' : 'restore'}`);
  },

  deleteWork(id: string, rowVersion: number): Promise<{ deleted: true }> {
    return request('DELETE', `/works/${id}`, { confirm: '删除', row_version: rowVersion });
  },

  listRefs(workId: string): Promise<{
    items: readonly RefItem[];
    count: number;
    limit: number;
    /** 参与融合且已解析的本数（不是导入总数）。 */
    participating: number;
    /** 设置页的「参考书数量」上限。 */
    refCount: number;
  }> {
    return request('GET', `/works/${workId}/refs`);
  },
  setRefParticipate(
    workId: string,
    refId: string,
    participate: boolean,
  ): Promise<{ refId: string; participate: boolean }> {
    return request('PATCH', `/works/${workId}/refs/${refId}`, { participate });
  },
  uploadRef(workId: string, file: File): Promise<{ refId: string; status: string }> {
    const form = new FormData();
    form.append('file', file, file.name);
    return request('POST', `/works/${workId}/refs`, form);
  },
  parseRef(workId: string, refId: string): Promise<{ taskId: string | null; reused?: boolean }> {
    return request('POST', `/works/${workId}/refs/${refId}/parse`);
  },
  /** 素材池清单（全库共享的书）。 */
  listRefLibrary(
    workId: string,
    input: { q?: string; limit?: number; offset?: number } = {},
  ): Promise<{
    items: readonly LibraryRefItem[];
    total: number;
    attached: number;
    limit: number;
    refCount: number;
    participating: number;
  }> {
    const query = new URLSearchParams();
    if (input.q !== undefined && input.q !== '') query.set('q', input.q);
    if (input.limit !== undefined) query.set('limit', String(input.limit));
    if (input.offset !== undefined) query.set('offset', String(input.offset));
    const suffix = query.toString() === '' ? '' : `?${query.toString()}`;
    return request('GET', `/works/${workId}/ref-library${suffix}`);
  },
  /** 全库素材池清单（不需要作品上下文；参考书总览页用）。 */
  listRefPool(
    input: { q?: string; limit?: number; offset?: number } = {},
  ): Promise<{ items: readonly PoolRefItem[]; total: number; limit: number }> {
    const query = new URLSearchParams();
    if (input.q !== undefined && input.q !== '') query.set('q', input.q);
    if (input.limit !== undefined) query.set('limit', String(input.limit));
    if (input.offset !== undefined) query.set('offset', String(input.offset));
    const suffix = query.toString() === '' ? '' : `?${query.toString()}`;
    return request('GET', `/refs${suffix}`);
  },
  /** 把库里已有的书挂到本作品（幂等；已 ready 的书不重解析、不重嵌入）。 */
  attachRef(
    workId: string,
    refId: string,
  ): Promise<{
    refId: string;
    attached: boolean;
    alreadyAttached: boolean;
    participate: boolean;
    reason?: string;
  }> {
    return request('POST', `/works/${workId}/refs/attach`, { ref_id: refId });
  },
  /** 只解除挂载，库中书与向量保留。 */
  detachRef(
    workId: string,
    refId: string,
  ): Promise<{ refId: string; detached: boolean; otherWorks: number }> {
    return request('POST', `/works/${workId}/refs/${refId}/detach`);
  },
  async waitForRefs(workId: string, options: { intervalMs?: number; timeoutMs?: number } = {}): Promise<readonly RefItem[]> {
    const interval = options.intervalMs ?? 700;
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    while (true) {
      const refs = await api.listRefs(workId);
      const pending = refs.items.some((ref) => ref.status === 'pending' || ref.status === 'parsing');
      if (!pending || Date.now() >= deadline) return refs.items;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  },

  startArchive(
    workId: string,
    source: 'reference' | 'own' = 'reference',
    resumeRunId?: string,
  ): Promise<{
    taskId: string;
    runId: string;
    totalChapters: number;
    batchChapters: number;
    source: 'reference' | 'own';
    resumed: boolean;
  }> {
    return request('POST', `/works/${workId}/archives`, {
      ...(source === 'own' ? { source } : {}),
      ...(resumeRunId === undefined ? {} : { resume_run_id: resumeRunId }),
    });
  },
  getExtractionRun(workId: string, runId: string): Promise<{ run: ExtractionRunView; steps: readonly ExtractionStepView[] }> {
    return request('GET', `/works/${workId}/archive-extractions/${runId}`);
  },
  getLatestArchiveExtraction(workId: string): Promise<{
    run: ExtractionRunView | null;
    source: 'reference' | 'own' | null;
    remainingChapters: number;
  }> {
    return request('GET', `/works/${workId}/archive-extractions/latest`);
  },
  listEntityProposals(workId: string): Promise<{ items: readonly EntityProposalView[] }> {
    return request('GET', `/works/${workId}/entity-proposals`);
  },
  decideEntityProposal(
    id: string,
    decision: 'approve' | 'reject',
    patch?: Record<string, unknown>,
  ): Promise<{ proposal: EntityProposalView; bible: Record<string, unknown> | null }> {
    return request('POST', `/entity-proposals/${id}/${decision}`, patch === undefined ? {} : { patch });
  },
  /**
   * 批量裁决待确认实体。批准多条只产出**一个**圣经版本——逐条批准会把整份圣经
   * 克隆 N 遍，作者想回退到「审批前」得翻上百版。
   */
  decideEntityProposals(
    ids: readonly string[],
    decision: 'approve' | 'reject',
  ): Promise<{ approved: number; rejected: number; skipped: number; bible: Record<string, unknown> | null }> {
    return request('POST', '/entity-proposals/decide-batch', { ids, decision });
  },
  /**
   * 改纲提案列表（#44）。提案由智能体在创作过程中提出，界面只读不创建，
   * 所以这里没有 createOutlineChange——作者不该自己提一份纲来「确认」自己的提案。
   */
  listOutlineChanges(
    workId: string,
    status?: OutlineChangeView['status'],
  ): Promise<{ items: readonly OutlineChangeView[] }> {
    return request('GET', `/works/${workId}/outline-changes${status === undefined ? '' : `?status=${status}`}`);
  },
  /**
   * 裁决改纲提案。`partial` 必须带 `applied`（作者点名的章纲子集），
   * 服务端会拒绝空 applied 的 partial——那与 accept 无异，是个含糊的确认。
   */
  decideOutlineChange(
    id: string,
    decision: 'accept' | 'partial' | 'reject',
    applied?: readonly OutlineChangeChapterView[],
  ): Promise<OutlineChangeView> {
    return request('POST', `/outline-changes/${id}/decide`, {
      decision,
      ...(applied === undefined ? {} : { applied }),
    });
  },
  async getLatestArchive(workId: string, refId?: string): Promise<ArchiveView | null> {
    try {
      return await request<ArchiveView>(
        'GET',
        refId === undefined
          ? `/works/${workId}/archives/latest`
          : `/works/${workId}/archives/latest?ref_id=${encodeURIComponent(refId)}`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
  async getLatestOwnArchive(workId: string): Promise<ArchiveView | null> {
    try {
      return await request<ArchiveView>('GET', `/works/${workId}/archives/latest?source=own`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
  /** 每本参考书的最新档案清单（按书分档后档案页用它做切换）。 */
  listArchives(workId: string): Promise<{ items: readonly ArchiveSummary[] }> {
    return request('GET', `/works/${workId}/archives`);
  },
  saveArchive(
    workId: string,
    archiveId: string,
    rowVersion: number,
    input: {
      plot: string;
      characters: readonly ArchiveCharacter[];
      world: readonly ArchiveWorld[];
      style: ArchiveStyle | null;
    },
  ): Promise<ArchiveView> {
    return request('POST', `/works/${workId}/archives/${archiveId}/versions`, {
      row_version: rowVersion,
      plot: input.plot,
      characters: input.characters.map((character) => ({
        name: character.name,
        role: character.role,
        identity: character.identity,
        traits: character.traits,
      })),
      world: input.world.map((item) => ({ name: item.name, rule: item.rule, taboo: item.taboo })),
      style: input.style,
    });
  },
  listOutlines(workId: string, level?: 'L0' | 'L1' | 'L2'): Promise<{ items: readonly OutlineView[] }> {
    return request('GET', `/works/${workId}/outlines${level === undefined ? '' : `?level=${level}`}`);
  },
  getOutline(id: string): Promise<OutlineDetailView> {
    return request('GET', `/outlines/${id}?chapterLimit=500`);
  },
  updateOutline(id: string, payload: Record<string, unknown>): Promise<OutlineView> {
    return request('PATCH', `/outlines/${id}`, { payload });
  },
  confirmOutline(id: string): Promise<OutlineView> {
    return request('POST', `/outlines/${id}/confirm`);
  },
  startOutlineCandidates(
    workId: string,
    input: {
      level: 'L0' | 'L1' | 'L2';
      count: number;
      prompt: string;
      refIds?: readonly string[];
      baseOn?: string | null;
    },
  ): Promise<{ batchId: string; taskId: string }> {
    return request('POST', `/works/${workId}/outline-candidates`, {
      level: input.level,
      count: input.count,
      prompt: input.prompt,
      ...(input.refIds === undefined ? {} : { refIds: input.refIds }),
      ...(input.baseOn === undefined ? {} : { baseOn: input.baseOn }),
    });
  },
  getLatestOutlineCandidateBatch(
    workId: string,
    level: 'L0' | 'L1' | 'L2',
  ): Promise<{ batch: OutlineCandidateBatchView | null }> {
    return request('GET', `/works/${workId}/outline-candidates?level=${level}`);
  },
  selectOutlineCandidate(
    batchId: string,
    ordinal: number,
  ): Promise<{ batch: OutlineCandidateBatchView; outline: OutlineView }> {
    return request('POST', `/outline-candidate-batches/${batchId}/select`, { ordinal });
  },
  startOutlineRefinement(
    outlineId: string,
    input: {
      feedback: string;
      mode: 'complete' | 'revise' | 'elaborate';
      refIds?: readonly string[];
    },
  ): Promise<{ batchId: string; taskId: string }> {
    return request('POST', `/outlines/${outlineId}/refine`, {
      feedback: input.feedback,
      mode: input.mode,
      ...(input.refIds === undefined ? {} : { refIds: input.refIds }),
    });
  },
  getLatestOutlineRefinement(
    outlineId: string,
  ): Promise<{ batch: OutlineCandidateBatchView | null }> {
    return request('GET', `/outlines/${outlineId}/refinements`);
  },
  startOutlineExpansion(
    outlineId: string,
    input: { feedback?: string; refIds?: readonly string[] },
  ): Promise<{ batchId: string; taskId: string }> {
    return request('POST', `/outlines/${outlineId}/expand`, {
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      ...(input.refIds === undefined ? {} : { refIds: input.refIds }),
    });
  },
  getLatestOutlineExpansion(
    outlineId: string,
  ): Promise<{ batch: OutlineCandidateBatchView | null }> {
    return request('GET', `/outlines/${outlineId}/expansions`);
  },
  discardOutlineCandidate(batchId: string): Promise<OutlineCandidateBatchView> {
    return request('POST', `/outline-candidate-batches/${batchId}/discard`, {});
  },
  getTask(id: string): Promise<TaskDetailView> {
    return request('GET', `/tasks/${id}`);
  },
  async waitForTask(id: string, options: { intervalMs?: number; timeoutMs?: number } = {}): Promise<TaskView> {
    const interval = options.intervalMs ?? 500;
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    while (true) {
      const detail = await api.getTask(id);
      if (!['queued', 'running', 'paused'].includes(detail.task.status) || Date.now() >= deadline) {
        return detail.task;
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  },
  clarify(workId: string, messages: readonly { role: 'user' | 'assistant'; content: string }[]): Promise<ClarifyResult> {
    return request('POST', `/works/${workId}/clarify`, { messages });
  },

  // ── 提示词版本库（S2-AI-02 / UI-02） ──────────────────────────────────
  listPrompts(workId: string): Promise<{ items: readonly PromptTemplateView[] }> {
    return request('GET', `/works/${workId}/prompts`);
  },
  createPromptVersion(
    templateId: string,
    content: string,
  ): Promise<{ templateId: string; version: { id: string; versionNo: number; contentHash: string; createdAt: string } }> {
    return request('POST', `/prompt-templates/${templateId}/versions`, { content });
  },
  rollbackPrompt(templateId: string, versionId: string): Promise<{ currentVersionId: string | null }> {
    return request('POST', `/prompt-templates/${templateId}/rollback`, { versionId });
  },
  listCalibrations(modelId: string): Promise<{
    items: readonly { layer: string; temperature: number | null; topP: number | null; score: number | null }[];
  }> {
    return request('GET', `/models/${modelId}/calibrations`);
  },
  startAbTest(
    chapterId: string,
    input: { versionA: string; versionB: string },
  ): Promise<{ abTestId: string; taskId: string }> {
    return request('POST', `/chapters/${chapterId}/ab-tests`, input);
  },
  getAbTest(id: string): Promise<AbTestView> {
    return request('GET', `/ab-tests/${id}`);
  },
  chooseAbTest(
    id: string,
    input: { chosen: 'a' | 'b'; reason?: string; adopt?: boolean },
  ): Promise<{ adoptedVersionId: string | null; abTest: { id: string; chosen: boolean | null; reason: string | null } }> {
    return request('POST', `/ab-tests/${id}/choose`, input);
  },

  getSettings(): Promise<Record<string, unknown>> {
    return request('GET', '/settings');
  },
  testModel(input: {
    kind: 'chat' | 'embedding' | 'rerank';
    provider: string;
    baseUrl: string;
    model: string;
    key: string;
  }): Promise<{ ok: boolean; kind: string; model: string; provider: string; latencyMs: number }> {
    return request('POST', '/models/test', input);
  },
  getWorkSettings(workId: string): Promise<WorkSettingsView> {
    return request('GET', `/works/${workId}/settings`);
  },
  updateWorkSettings(workId: string, patch: Record<string, unknown>): Promise<{ settings: WorkSettingsView; effectiveFrom: string }> {
    return request('PATCH', `/works/${workId}/settings`, patch);
  },
  updateSettings(patch: Record<string, unknown>): Promise<Record<string, unknown>> {
    return request('PUT', '/settings', patch);
  },

  /** 备份账本列表（含 daily / manual / pre_upgrade / pre_delete）。 */
  listBackups(): Promise<{ items: readonly BackupView[] }> {
    return request('GET', '/backups');
  },
  createBackup(input: {
    kind?: 'manual' | 'daily';
    label?: string;
    encrypt?: boolean;
    passphrase?: string;
  }): Promise<BackupView> {
    return request('POST', '/backup', input);
  },
  /** 整库恢复：用该备份文件覆盖当前全部数据（加密备份必须带口令）。 */
  restoreBackup(input: { backupId: string; passphrase?: string }): Promise<Record<string, unknown>> {
    return request('POST', '/restore', input);
  },

  createImport(file: File, title?: string): Promise<{ importId: string; workId: string; status: string }> {
    const form = new FormData();
    form.append('file', file, file.name);
    if (title !== undefined && title !== '') form.append('title', title);
    return request('POST', '/imports', form);
  },
  getImport(id: string): Promise<ImportView> {
    return request('GET', `/imports/${id}`);
  },
  parseImport(id: string): Promise<{ importId: string; detectedChapters: number; wordCount: number; strategy: string }> {
    return request('POST', `/imports/${id}/parse`);
  },
  updateImportChapters(id: string, chapters: readonly ImportChapter[]): Promise<ImportView> {
    return request('PATCH', `/imports/${id}/chapters`, { chapters });
  },
  commitImport(id: string): Promise<{
    importId: string;
    workId: string;
    chapterCount: number;
    taskId: string;
    consistency: { issues: number; detected: number; taskStatus: string };
  }> {
    return request('POST', `/imports/${id}/commit`);
  },
  getChapterAiStyle(chapterId: string): Promise<AiStyleResponse> {
    return request('GET', `/chapters/${chapterId}/ai-style`);
  },
  runChapterAiStyle(chapterId: string): Promise<AiStyleResponse> {
    return request('POST', `/chapters/${chapterId}/ai-style`);
  },
  /** #51 混合检索：一次拿参考片段 + 设定条目 + 素材（S3-UI-01 抽屉的数据源）。 */
  searchWork(
    workId: string,
    q: string,
    input: { readonly kinds?: readonly string[]; readonly k?: number; readonly refId?: string } = {},
  ): Promise<SearchResponse> {
    const params = new URLSearchParams({ work_id: workId, q });
    if (input.kinds !== undefined) params.set('kinds', input.kinds.join(','));
    if (input.k !== undefined) params.set('k', String(input.k));
    if (input.refId !== undefined) params.set('ref_id', input.refId);
    return request('GET', `/search?${params.toString()}`);
  },
  /** #17 设定圣经：无圣经时后端 404，速查卡按「尚无设定」处理。 */
  async getBible(workId: string): Promise<BibleView | null> {
    try {
      return await request<BibleView>('GET', `/works/${workId}/bible`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
  /** #18 编辑设定条目：服务端复制新圣经版本，只对后续生成生效。 */
  updateBibleEntity(
    workId: string,
    entity: BibleEntityKind,
    entityId: string,
    patch: Record<string, unknown>,
  ): Promise<{ bible: BibleView; entity: Record<string, unknown> }> {
    return request('PATCH', `/works/${workId}/bible/${entity}/${entityId}`, patch);
  },
  /**
   * 新增设定条目（如线索板里新埋一条伏笔）。
   * 注意：返回的是**新版本**的圣经，后续操作必须用新 id——旧 id 已失效。
   */
  createBibleEntity(
    workId: string,
    entity: BibleEntityKind,
    input: Record<string, unknown>,
  ): Promise<{ bible: BibleView; entity: Record<string, unknown> }> {
    return request('POST', `/works/${workId}/bible/${entity}`, input);
  },
  /** 删除设定条目：复制出新版本时跳过该行。 */
  deleteBibleEntity(workId: string, entity: BibleEntityKind, entityId: string): Promise<BibleView> {
    return request('DELETE', `/works/${workId}/bible/${entity}/${entityId}`);
  },
  /** #48 素材库：按标签检索（tags 逗号分隔由服务端解析）。 */
  listMaterials(workId: string, input: { readonly tags?: readonly string[]; readonly kind?: string } = {}): Promise<{ items: readonly MaterialView[]; nextCursor: string | null }> {
    const params = new URLSearchParams();
    if (input.tags !== undefined && input.tags.length > 0) params.set('tags', input.tags.join(','));
    if (input.kind !== undefined) params.set('kind', input.kind);
    const query = params.toString();
    return request('GET', `/works/${workId}/materials${query === '' ? '' : `?${query}`}`);
  },
  createMaterial(workId: string, input: MaterialInput): Promise<MaterialView> {
    return request('POST', `/works/${workId}/materials`, input);
  },
  updateMaterial(id: string, input: Partial<MaterialInput>): Promise<MaterialView> {
    return request('PATCH', `/materials/${id}`, input);
  },
  deleteMaterial(id: string): Promise<{ deleted: boolean }> {
    return request('DELETE', `/materials/${id}`);
  },
  listIssues(workId: string): Promise<{ items: readonly ConsistencyIssue[] }> {
    return request('GET', `/works/${workId}/consistency-issues`);
  },
};

/** 读取生成 SSE；返回最后收到的事件 id（断线可传回重连）。 */
export async function streamGeneration(
  generationId: string,
  handlers: GenerationStreamHandlers,
  options: { readonly lastEventId?: string; readonly signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const response = await fetch(`${API_BASE}/generations/${generationId}/stream`, {
    headers: {
      accept: 'text/event-stream',
      ...(options.lastEventId === undefined ? {} : { 'last-event-id': options.lastEventId }),
    },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!response.ok) {
    const envelope = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new ApiError(envelope.code ?? 'E_INTERNAL', envelope.message ?? `HTTP ${String(response.status)}`, response.status);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('SSE 响应没有 body');
  const decoder = new TextDecoder();
  let buffer = '';
  let lastId: string | undefined = options.lastEventId;
  let stopped = false;
  try {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let id = '';
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/u)) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('id:')) id = line.slice(3).trim();
          else if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (id !== '') lastId = id;
        if (dataLines.length > 0) {
          const data = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
          if (event === 'meta') handlers.onMeta?.(data);
          else if (event === 'token') handlers.onToken?.(String(data.text ?? ''), Number(data.i ?? 0));
          else if (event === 'consistency') {
            handlers.onConsistency?.({
              open: Number(data.open ?? 0),
              issues: Array.isArray(data.issues) ? (data.issues as Record<string, unknown>[]) : [],
            });
          } else if (event === 'style') handlers.onStyle?.(data);
          else if (event === 'cost') handlers.onCost?.(data);
          else if (event === 'warning') handlers.onWarning?.(data);
          else if (event === 'phase') handlers.onPhase?.(data);
          else if (event === 'audit') handlers.onAudit?.(data);
          else if (event === 'budget') handlers.onBudget?.(data);
          else if (event === 'done') {
            handlers.onDone?.(data);
            stopped = true;
          } else if (event === 'error') {
            handlers.onError?.({
              code: String(data.code ?? 'E_MODEL_5XX'),
              message: String(data.message ?? '生成失败'),
              retryable: data.retryable === true,
              ...(typeof data.taskId === 'string' ? { taskId: data.taskId } : {}),
            });
            stopped = true;
          } else if (event === 'resync') {
            handlers.onResync?.(data);
            stopped = true;
          }
        }
        if (stopped) break;
        index = buffer.indexOf('\n\n');
      }
      if (stopped) break;
    }
  } finally {
    reader.releaseLock();
  }
  return lastId;
}
