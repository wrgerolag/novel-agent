/**
 * /api/v1 客户端（S1-UI-02）。
 *
 * UI 不 import 任何后端包（架构 §3.2 规则①），只经 HTTP + 本地类型描述消费。
 * dev 由 Vite proxy 转发到 127.0.0.1:7801；生产由 Electron/静态服务同源提供。
 */
'use strict';

import type { ModelSlotSelection } from '@novel/shared-types';
import { isLiveTaskStatus } from '@novel/shared-types';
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
  signal?: AbortSignal,
): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  // 本地服务没起来 / 网络断开时 fetch 抛 TypeError（不是 ApiError），
  // 19 处页面 catch 只认 ApiError，会把断网当成「XX 加载失败」误导排查。
  // 统一在此折算成 E_OFFLINE（B1-11，1 处覆盖全部调用点）。
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        ...(isForm || body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: isForm ? body : JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (networkError) {
    if (signal?.aborted === true) throw networkError;
    throw new ApiError(
      'E_OFFLINE',
      '本地服务未响应：请确认应用已启动（托盘图标），或稍后重试',
      0,
      networkError instanceof Error ? networkError.message : String(networkError),
    );
  }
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
  readonly wordCount: number;
  readonly chapterCount: number;
  readonly rowVersion: number;
  /** 作品库列表直接可见的创作口径（与设置页同源；join work_settings 带出）。 */
  readonly stylePreset: string | null;
  readonly beatMode: 'direct' | 'refined';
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
  /** 查资料辅助（FR-24）：默认 false；开着时大纲页才出现「查资料」入口。 */
  readonly researchEnabled: boolean;
  /** 风格预设 id（fanqie/literary/suspense/gufeng/humor）；null = 不使用（默认链路）。 */
  readonly stylePreset: string | null;
  /** C1 两段式生成档位：direct = 单次直出（默认）；refined = 先规划拍点再写正文（+1 次轻量调用）。 */
  readonly beatMode: 'direct' | 'refined';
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

/** 推荐档位：按排名定的相对档（1–3 优先看 / 4–7 相关 / 8+ 可参考），不是精确相关度。 */
export type RefRecommendTier = 'primary' | 'related' | 'reference';

/** 推荐清单里的一本：不给「相关度 57.8%」这类伪精确数字，只给档位。 */
export interface RefRecommendItem {
  readonly id: string;
  readonly title: string;
  readonly format: string;
  readonly wordCount: number;
  readonly chapterCount: number;
  /** 全库共有几部作品挂着这本书。 */
  readonly workCount: number;
  readonly tier: RefRecommendTier;
}

/** 推荐响应：items 之外带进度口径与降级原因（面板据此渲染进度/提示）。 */
export interface RefRecommendationView {
  readonly items: readonly RefRecommendItem[];
  readonly remainingSlots: number;
  readonly limit: number;
  /** 已有当前模型画像的书数。 */
  readonly profiled: number;
  /** ready 但还没画像的书数（后台补齐中）。 */
  readonly profileable: number;
  /** 还在解析中的书数。 */
  readonly profiling: number;
  readonly degraded: boolean;
  /** work_full / no_embedding / embedding_failed / null。 */
  readonly reason: string | null;
}

/** 画像建设进度（GET /refs/profile-status；只有计数，没有书名与正文）。 */
export interface RefProfileStatusView {
  readonly totalRefs: number;
  readonly readyRefs: number;
  readonly profiledRefs: number;
  readonly missingRefs: number;
  readonly parsingRefs: number;
  readonly embeddingReady: boolean;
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
  /** 用户是否已校正过这一版档案；`confirmed` 是作品进入「规划中」的守卫条件（PRD §9.2）。 */
  readonly status: 'draft' | 'confirmed';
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

/** 版本清单里的一条（不带正文；正文按需 `getChapterVersion` 再取，避免一次拉十几万字）。 */
export interface ChapterVersionSummary {
  readonly id: string;
  readonly versionNo: number;
  readonly wordCount: number;
  readonly wordCountUnit?: string;
  readonly state?: string;
  readonly origin: string;
  readonly createdAt: string;
  readonly isCurrent: boolean;
  readonly isAdopted: boolean;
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

/** #68 的生成侧元数据（时间、实际模型链路留下的三个哈希、真实用量）。 */
export interface ChapterGenerationMeta {
  readonly id: string;
  readonly status: string;
  readonly createdAt: string;
  readonly promptBundleHash: string | null;
  readonly cachePrefixHash: string | null;
  readonly constraintBundleHash: string | null;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly costMicro: string;
  /** P0-C：各阶段耗时（毫秒），键见 `STAGE_LABELS`。 */
  readonly durationMs?: number | null;
  readonly ttftMs?: number | null;
  readonly stageTimings?: Readonly<Record<string, number>> | null;
  /** P0-C：本次生成实际用到的各层模板版本 id。 */
  readonly promptVersions?: Readonly<Record<string, string>> | null;
}

/**
 * 本章最近一次生成的发送清单。
 *
 * `manifest` 是 `generations.context_manifest_json` 原样透出（历史 jsonb，字段随版本增减），
 * 结构与容错解析都在 `lib/context-manifest.ts`，不在这里假装它是强类型。
 */
export interface ChapterContextView {
  readonly generation: ChapterGenerationMeta | null;
  readonly manifest: Record<string, unknown> | null;
}

/** 文风仪表盘聚合态（P0-1 / P1-4 / P1-5；镜像 server 的 `StyleDashboard`）。 */
export interface StyleDashboardFusionPlanView {
  readonly orientation: string;
  readonly hasStyleRole: boolean;
  readonly styleAnchorTitle: string | null;
  readonly avoidCollapsed: boolean;
  readonly avoidedRefTitles: readonly string[];
}

export interface StyleDashboardConflictView {
  readonly presetId: string;
  readonly presetName: string;
  readonly dimensions: readonly string[];
  readonly message: string;
}

/** P0-3 贴合度（observe）：生成章 vs 文风锚参考书声线，镜像 server `StyleClosenessReport`。 */
export interface StyleClosenessDimensionView {
  readonly key: string;
  readonly label: string;
  readonly reference: number;
  readonly chapter: number;
  readonly bandLow: number;
  readonly bandHigh: number;
  readonly inBand: boolean;
  readonly closeness: number;
}

export interface StyleClosenessView {
  readonly targetRefId: string | null;
  readonly targetRefTitle: string;
  readonly sampleCount: number;
  readonly score: number | null;
  readonly verdict: 'close' | 'drift' | 'far' | 'insufficient' | 'no_anchor';
  readonly dimensions: readonly StyleClosenessDimensionView[];
  readonly note: string;
}

export interface StyleDashboardView {
  readonly stylePreset: { readonly id: string; readonly name: string; readonly overriddenSlots: readonly string[] } | null;
  readonly imitationStrength: 'light' | 'medium' | 'heavy';
  readonly referencePlanning: 'off' | 'auto' | 'always';
  readonly fusionPlan: StyleDashboardFusionPlanView | null;
  readonly styleConflicts: readonly StyleDashboardConflictView[];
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
  /** P0-3：由服务端按 key 给出的槽位元数据（旧版服务端可能缺字段，故可选）。 */
  readonly taskKind?: string;
  readonly participates?: boolean;
  readonly role?: 'assembled' | 'task' | 'fallback' | 'retired';
  readonly editable?: boolean;
  /** P0-4：变量契约；未登记模板为 null。 */
  readonly variables?: {
    readonly requiredVars: readonly string[];
    readonly allowedVars: readonly string[];
  } | null;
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
    /** 生成前检索规划（A+B 的 B 层）。 */
    readonly referencePlanning: 'off' | 'auto' | 'always';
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

/** 角色声音卡（D4）：一人一条，`ready=false` 表示台词还够不上建卡。 */
export interface VoicePrintView {
  readonly characterId: string;
  readonly name: string;
  readonly speech: string | null;
  readonly sampleCount: number;
  readonly avgSentenceLen: number | null;
  readonly catchphrases: readonly string[];
  readonly builtAt: string | null;
  readonly fromChapterTo: number | null;
  readonly ready: boolean;
}

export interface VoicePrintsView {
  readonly workId: string;
  readonly bibleId: string | null;
  readonly minSamples: number;
  readonly characters: readonly VoicePrintView[];
  readonly ready: number;
  readonly card: string;
}

export interface VoicePrintsRebuildView {
  readonly workId: string;
  readonly scannedChapters: number;
  readonly characters: readonly {
    readonly characterId: string;
    readonly name: string;
    readonly sampleCount: number;
    readonly catchphrases: readonly string[];
    readonly avgSentenceLen: number;
  }[];
  readonly cleared: number;
  readonly reason: 'ok' | 'no_chapters' | 'insufficient_samples';
}

/** 盲评配对（S-04）：只带正文与 ref，**不含来源**。 */
export interface BlindPairView {
  readonly pairId: string;
  readonly chapterNo: number;
  readonly leftRef: string;
  readonly rightRef: string;
  readonly leftText: string;
  readonly rightText: string;
  readonly leftChars: number;
  readonly rightChars: number;
  readonly rated: boolean;
}

export interface BlindReviewView {
  readonly workId: string;
  readonly total: number;
  readonly skippedShort: number;
  readonly ratedTotal: number;
  readonly ratingCount: number;
  readonly pairs: readonly BlindPairView[];
}

export interface BlindReviewReportView {
  readonly workId: string;
  readonly n: number;
  readonly humanWins: number;
  readonly aiWins: number;
  readonly ties: number;
  readonly point: number;
  readonly wilsonLower: number;
  readonly kappa: number | null;
  readonly retestPairs: number;
  readonly aiScoreCorrelation: number | null;
  readonly scoredRatings: number;
  readonly ignored: number;
  readonly byConfidence: readonly { readonly confidence: string; readonly n: number; readonly humanRate: number }[];
  readonly targets: { readonly n: number; readonly point: number; readonly wilsonLower: number; readonly kappa: number };
  readonly passes: {
    readonly n: boolean;
    readonly point: boolean;
    readonly wilsonLower: boolean;
    readonly kappa: boolean | null;
  };
  readonly verdict: string;
}

export interface NarrativeDiversityView {
  readonly workId: string;
  readonly chapters: number;
  readonly openingEntropy: number;
  readonly hookEntropy: number;
  readonly imageryOverlap: number;
  readonly openings: Readonly<Record<string, number>>;
  readonly hooks: Readonly<Record<string, number>>;
  readonly warnings: readonly string[];
  readonly chapterRange: { readonly from: number; readonly to: number } | null;
}

export interface PersonalLexiconItemView {
  readonly id: string;
  readonly phrase: string;
  readonly tier: 'zero' | 'density' | 'exempt';
  readonly status: 'proposed' | 'confirmed' | 'dismissed';
  readonly deletedCount: number;
  readonly keptCount: number;
  readonly samples: readonly { readonly chapterNo: number | null; readonly excerpt: string }[];
  readonly createdAt: string;
}

export interface PersonalLexiconView {
  readonly workId: string;
  readonly items: readonly PersonalLexiconItemView[];
  readonly counts: { readonly proposed: number; readonly confirmed: number; readonly dismissed: number };
}

export interface PersonalLexiconProposeView {
  readonly workId: string;
  readonly scannedChapters: number;
  readonly comparedPairs: number;
  readonly proposed: number;
  readonly exempt: number;
  readonly inserted: number;
  readonly updated: number;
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
  /**
   * `'sequel'` = 续写分析从原文推断出来的草稿（需要作者确认才算数）；
   * 服务端还没升级时该字段缺失，按 `'manual'` 处理。
   */
  readonly origin?: 'manual' | 'sequel';
  /** 未确认的草稿不参与注入与提醒。缺字段按已确认（存量都是人工记的）。 */
  readonly confirmed?: boolean;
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

/** 圣经版本复制后的「旧 id → 新 id」（S-07）：四类恒存在，没有时是空对象。 */
export type BibleIdMapView = Record<BibleEntityKind, Record<string, string>>;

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

/** 章纲落成章节的收据：created 是本次新增的待写章节，重复补齐时为空。 */
/** 确认 L2 的级联后果：改纲之后到底有几章需要重看、几章只是换了版本指针。 */
export interface OutlineCascadeView {
  readonly markedStale: number;
  readonly unbound: number;
  readonly rebound: number;
}

export interface MaterializeChaptersView {
  readonly workId: string;
  readonly outlineId: string;
  readonly outlineChapterCount: number;
  readonly created: readonly {
    readonly id: string;
    readonly chapterNo: number;
    readonly title: string | null;
    readonly volumeNo: number;
  }[];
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

// ── 续写（FR-12 增强） ──
/** 续写来源事实：源是库内参考书还是某次导入。 */
export interface SequelSourceView {
  readonly kind: 'ref' | 'import';
  readonly refId: string | null;
  readonly importId: string | null;
  readonly sourceTitle: string;
  readonly chapterCount: number;
  readonly maxChapterNo: number;
  readonly totalWords: number;
  readonly materializedAt: string;
}

export interface SequelRecapFactView {
  readonly chapterNo: number | null;
  readonly event: string;
}

export interface SequelRecapCharacterView {
  readonly name: string;
  readonly role: string | null;
  readonly state: string;
  readonly lastChapterNo: number | null;
}

/** 前情账本快照（合并后的），界面上「模型记住了哪些既成事实」。 */
export interface SequelRecapView {
  readonly summary: string;
  readonly facts: readonly SequelRecapFactView[];
  readonly characters: readonly SequelRecapCharacterView[];
  readonly openQuestions: readonly string[];
  readonly throughChapterNo: number;
}

export interface SequelProgressView {
  readonly originKind: 'new' | 'sequel';
  readonly source: SequelSourceView | null;
  readonly chapterCount: number;
  readonly maxChapterNo: number;
  readonly nextChapterNo: number;
  readonly analyzedThroughChapterNo: number;
  readonly summarizedChapters: number;
  /** >0 就还能再跑一轮（单次运行有章数上限，一本长书必然分轮）。 */
  readonly pendingSummaryChapters: number;
  readonly recap: SequelRecapView | null;
  readonly threads: { readonly total: number; readonly pending: number };
  /**
   * 上一轮分析的真实结果（没跑过就是 null）。
   *
   * 失败章与失败批数必须能摆到面板上：任务绿了、提示说「已更新」，
   * 而账本其实没生成，是作者最没法自查的一种状态。
   */
  readonly lastRun: SequelLastRunView | null;
}

export interface SequelLastRunView {
  readonly taskId: string;
  readonly status: string;
  readonly errorCode: string | null;
  readonly result: {
    readonly summarized?: number;
    readonly summaryFailed?: number;
    readonly summaryFailures?: readonly { readonly chapterNo: number; readonly code: string }[];
    readonly recapBatches?: number;
    readonly recapFailedBatches?: number;
    readonly threadsBatches?: number;
    readonly threadsFailedBatches?: number;
    readonly ledgerWindowFull?: boolean;
    readonly recapThroughChapterNo?: number;
    readonly threadsCreated?: number;
    readonly aborted?: boolean;
  } | null;
}

/** 参考书正文落地成作品章节的结果。 */
export interface MaterializeManuscriptView {
  readonly workId: string;
  readonly refId: string;
  readonly sourceTitle: string;
  readonly created: number;
  readonly skipped: number;
  readonly emptyChapters: number;
  readonly maxChapterNo: number;
  readonly totalWords: number;
  readonly consistency: { readonly taskId: string; readonly issues: number };
  readonly requiresOwnArchive: true;
  /**
   * 源书原本挂在本作品上且参与注入：落地时服务端把它退出参与集合——
   * 同一本书不该既逐章进「上一章正文」又进「参考书片段」。没挂载过就是 false。
   */
  readonly sourceStoppedParticipating: boolean;
}

// ── 仿写：融合方案 ──
export type FusionRoleView = 'style' | 'structure' | 'world' | 'character' | 'tone' | 'avoid';

export interface FusionPlanRoleView {
  readonly refId: string;
  readonly refTitle: string;
  readonly role: FusionRoleView;
  readonly weight: number;
}

export interface FusionPlanItemView {
  readonly ordinal: number;
  readonly orientation: 'style' | 'structure' | 'world';
  readonly name: string;
  readonly oneLiner: string;
  readonly roles: readonly FusionPlanRoleView[];
  readonly keep: readonly string[];
  readonly avoid: readonly string[];
  readonly transplant: {
    readonly genre: string | null;
    readonly worldRules: readonly string[];
    readonly characterFunctions: readonly string[];
  };
  readonly readerPromise: string;
  readonly differentiators: readonly string[];
  readonly recommendedStrength: 'light' | 'medium' | 'heavy';
  readonly riskNotes: readonly string[];
}

export interface FusionPlanBatchView {
  readonly id: string;
  readonly workId: string;
  readonly prompt: string;
  readonly source: Record<string, unknown>;
  readonly plans: readonly FusionPlanItemView[];
  readonly status: 'proposed' | 'adopted' | 'expired';
  readonly selectedOrdinal: number | null;
  readonly taskId: string | null;
  readonly adoptedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 被排除的书：仿写最容易误导人的地方就是「我明明选了 5 本」。 */
export interface FusionExclusionView {
  readonly refId: string;
  readonly title: string;
  readonly reason: 'not_ready' | 'not_participating' | 'over_ref_count';
  readonly hint: string;
}

export interface FusionPlansView {
  readonly latest: FusionPlanBatchView | null;
  readonly adopted: FusionPlanBatchView | null;
  readonly effectiveRefIds: readonly string[];
  readonly excluded: readonly FusionExclusionView[];
  readonly refCount: number;
  readonly imitationStrength: 'light' | 'medium' | 'heavy';
  readonly attachedCount: number;
}

export interface StartFusionPlansView {
  readonly planId: string;
  readonly taskId: string;
  readonly effectiveRefIds: readonly string[];
  readonly excluded: readonly FusionExclusionView[];
}

export interface TaskView {
  readonly id: string;
  /** 所属作品（任务中心跨作品列出时用来按作品过滤/标注）。 */
  readonly workId?: string;
  readonly workTitle?: string | null;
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

/** 文风修订（FR-08）：产物是待合并修订稿，逐段确认后才替换正文。 */
export interface StyleRevisionView {
  readonly mode: string;
  readonly revisionId: string;
  readonly pendingVersionId: string;
  readonly pendingVersionNo: number;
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
/** 备份健康度（S-11）：首页据此提示「该备份了 / 上次演练失败」。 */
export interface BackupHealthView {
  readonly lastBackupAt: string | null;
  readonly lastBackupKind: string | null;
  readonly ageHours: number | null;
  readonly dueAfterDays: number;
  readonly due: boolean;
  readonly lastDrill: { readonly at: string; readonly ok: boolean } | null;
}

/** 恢复演练报告（S-11）：恢复到临时库校验后即删，不动正式库。 */
export interface DrillReportView {
  readonly ok: boolean;
  readonly backupId: string;
  readonly drillDatabase: string;
  readonly durationMs: number;
  readonly tables: number;
  readonly expectedTables: number;
  readonly missingTables: readonly string[];
  readonly works: number;
  readonly chapters: number;
  readonly failureReason: string | null;
  readonly cleanedUp: boolean;
}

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

/** 查资料简报视图（FR-24）：与 shared-types ResearchBrief 同构，UI 只读渲染。 */
export interface ResearchBriefView {
  readonly topics: readonly {
    readonly topic: string;
    readonly facts: readonly {
      readonly fact: string;
      readonly sourceIdx: readonly number[];
      readonly contested?: boolean;
    }[];
  }[];
}

export interface ResearchItemView {
  readonly idx: number;
  readonly query: string;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly kept: boolean;
}

export interface ResearchBatchView {
  readonly batchId: string;
  readonly status: 'pending' | 'adopted' | 'expired';
  readonly taskId: string | null;
  readonly provider: string;
  readonly queries: readonly string[];
  readonly fingerprint: string | null;
  readonly brief: ResearchBriefView | null;
  readonly adoptedAt: string | null;
  readonly createdAt: string;
  readonly items: readonly ResearchItemView[];
}

/** 设置页提供商卡片视图：永不回 Key 明文，只有 last4 与 hasKey。 */
export interface ResearchProvidersView {
  readonly selected: string;
  readonly defaultProvider: string;
  readonly items: readonly {
    readonly provider: string;
    readonly label: string;
    readonly requiresKey: boolean;
    readonly hasKey: boolean;
    readonly keyLast4: string | null;
  }[];
}

/** 核实发现视图（FR-24.1）：verdict 三态；decision 是作者裁决（null=未处理）。 */
export interface VerificationFindingView {
  readonly assertionId: string;
  readonly verdict: 'consistent' | 'inconsistent' | 'unclear';
  readonly evidence: string;
  readonly sourceIdx: readonly number[];
  readonly decision: 'apply' | 'ignore' | 'waive' | null;
}

/** 核实批视图：断言 + 发现 + 取证来源。 */
export interface VerificationView {
  readonly verificationId: string;
  readonly taskId: string | null;
  readonly outlineId: string | null;
  readonly provider: string;
  readonly status: 'running' | 'done';
  readonly createdAt: string;
  readonly assertions: readonly { readonly id: string; readonly text: string; readonly chapterNo?: number }[];
  readonly findings: readonly VerificationFindingView[] | null;
  readonly items: readonly { readonly idx: number; readonly query: string; readonly title: string; readonly url: string; readonly snippet: string }[];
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
  /**
   * 改作品基本信息（#PATCH /works/{id}）。
   *
   * `rowVersion` 是必填的乐观锁：界面拿到的是列表里的旧版本号时，服务端判 409 而不是静默覆盖。
   */
  updateWork(
    workId: string,
    input: { title?: string; genre?: string; targetLength?: number; status?: string; rowVersion: number },
  ): Promise<WorkItem> {
    return request('PATCH', `/works/${workId}`, {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.genre === undefined ? {} : { genre: input.genre }),
      ...(input.targetLength === undefined ? {} : { target_length: input.targetLength }),
      ...(input.status === undefined ? {} : { status: input.status }),
      row_version: input.rowVersion,
    });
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
  /**
   * 本章历史版本清单（FR-09）。
   *
   * 后端 #29–#31 三条路由与存储层一直齐全，但界面此前**连方法都没有**，
   * 作者改坏了正文只能靠可读导出里的 JSON 翻旧稿——所以这里补的是「有接口无入口」那条。
   */
  listChapterVersions(chapterId: string): Promise<{ items: readonly ChapterVersionSummary[] }> {
    return request('GET', `/chapters/${chapterId}/versions`);
  },
  /** 单个版本的完整记录（含正文），用来在回退前先看一眼当时写的是什么。 */
  getChapterVersion(versionId: string): Promise<ChapterVersionItem> {
    return request('GET', `/versions/${versionId}`);
  },
  /** 回退到指定版本；服务端同时把后续有正文的章标待复核，回 `staleCount`。 */
  rollbackChapter(
    chapterId: string,
    versionId: string,
  ): Promise<{ version: ChapterVersionItem; chapter: ChapterItem; staleCount: number }> {
    return request('POST', `/chapters/${chapterId}/rollback`, { versionId });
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
  /** #68 本章最近一次主笔生成的发送清单（manifest 即发送清单，架构 §8.1）。 */
  getChapterContext(chapterId: string): Promise<ChapterContextView> {
    return request('GET', `/chapters/${chapterId}/context`);
  },
  /** 文风仪表盘（P0-1 / P1-4 / P1-5）：四套文风旋钮聚合态 + 冲突/兜底告警。 */
  getStyleDashboard(workId: string): Promise<StyleDashboardView> {
    return request('GET', `/works/${workId}/style-dashboard`);
  },
  /** P0-3 贴合度（observe）：本章正文与文风锚参考书声线的逐维对比，可随时重算。 */
  getStyleCloseness(chapterId: string): Promise<StyleClosenessView> {
    return request('GET', `/chapters/${chapterId}/style-closeness`);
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
  /**
   * 任务列表。传 workId 只看某一本；不传 = 全库所有作品（任务中心默认口径）。
   *
   * 只按作品过滤是有代价的：抽屉打开时若解析不到当前作品（在作品库/首页、或
   * lastWorkId 指向别的书），就会显示「本作品暂无任务」，而别的书正跑着任务。
   */
  listTasks(workId?: string, limit = 30): Promise<{ items: readonly TaskView[]; nextCursor: string | null }> {
    const query = `limit=${String(limit)}${workId === undefined || workId === '' ? '' : `&workId=${encodeURIComponent(workId)}`}`;
    return request('GET', `/tasks?${query}`);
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
    options: { signal?: AbortSignal } = {},
  ): Promise<SuggestView> {
    return request('POST', `/chapters/${chapterId}/suggestions`, input, {}, options.signal);
  },
  /**
   * 文风修订（FR-08）：产出「待合并修订稿」，必须逐段确认才替换正文。
   * 未配置修订模型时 503 `E_KEY_MISSING`，detail 带 `actionUrl=/settings/models`。
   */
  reviseChapterStyle(
    chapterId: string,
    input: { mode?: 'auto' | 'imitation'; styleHints?: readonly string[] } = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<StyleRevisionView> {
    return request('POST', `/chapters/${chapterId}/style-revisions`, input, {}, options.signal);
  },
  continueScene(
    chapterId: string,
    input: { tail?: string; summary?: string; sceneChange?: string; nextBeat?: string; wordTarget?: number },
    options: { signal?: AbortSignal } = {},
  ): Promise<ContinuationView> {
    return request('POST', `/chapters/${chapterId}/continuation`, input, {}, options.signal);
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
      referencePlanning?: 'off' | 'auto' | 'always';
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
  /** 作品状态机的用户动作（PRD §9.2）：创作中 ⇄ 已完成。状态没有直接 PATCH 这条路。 */
  completeWork(id: string): Promise<WorkItem> {
    return request('POST', `/works/${id}/complete`);
  },
  reopenWork(id: string): Promise<WorkItem> {
    return request('POST', `/works/${id}/reopen`);
  },
  /** 确认某一版档案；服务端顺带把作品从「草稿」推进到「规划中」。 */
  confirmArchive(archiveId: string, confirmed = true): Promise<{
    archive: { id: string; workId: string; version: number; status: 'draft' | 'confirmed' };
    workStatusTransitioned: boolean;
  }> {
    return request('POST', `/archives/${archiveId}/confirm`, { confirmed });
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
  /**
   * 参考书推荐（新建向导第 2 步）：书籍画像向量一次精确扫描，毫秒级。
   * 画像没建齐时后台补齐，`profileable` 是待补数——面板轮询 profile-status 看进度。
   */
  recommendRefs(
    workId: string,
    input: { query: string; genre?: string; limit?: number },
  ): Promise<RefRecommendationView> {
    return request('POST', `/works/${workId}/refs/recommend`, input);
  },
  /** 画像建设进度（不触发嵌入；轮询用）。 */
  getRefProfileStatus(): Promise<RefProfileStatusView> {
    return request('GET', '/refs/profile-status');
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

  // ── 续写（FR-12 增强） ──
  /**
   * 把库内参考书的正文落地成本作品章节。
   *
   * 慢动作（几百章要逐章写库 + 跑规则体检），但不调模型，秒级到十几秒；
   * 幂等：同一本书重复调用只补没落成的章，不会产出第二个版本。
   */
  materializeManuscript(workId: string, refId: string): Promise<MaterializeManuscriptView> {
    return request('POST', `/works/${workId}/refs/${refId}/materialize-manuscript`, {});
  },
  getSequelProgress(workId: string): Promise<SequelProgressView> {
    return request('GET', `/works/${workId}/sequel`);
  },
  /** 续写分析（异步）：梗概 → 前情账本 → 未回收线索。一次最多处理 summaryBudget 章。 */
  startSequelAnalyze(
    workId: string,
    input: { summaryBudget?: number } = {},
  ): Promise<{
    taskId: string;
    pendingChapters: number;
    chapterCount: number;
    nextChapterNo: number;
    analyzedThroughChapterNo: number;
    /** 本轮梗概上限（服务端硬顶）：提示必须用它，不能用全部待办数。 */
    summaryBudget: number;
  }> {
    return request('POST', `/works/${workId}/sequel/analyze`, input);
  },
  /** 确认线索草稿（一个请求只产一个圣经版本）；不给 ids = 确认全部未确认的。 */
  confirmSequelThreads(
    workId: string,
    ids?: readonly string[],
  ): Promise<{ confirmed: number; bibleVersion: number; remaining: number }> {
    return request('POST', `/works/${workId}/sequel/threads/confirm`, ids === undefined ? {} : { ids });
  },

  // ── 仿写：融合方案 ──
  getFusionPlans(workId: string): Promise<FusionPlansView> {
    return request('GET', `/works/${workId}/fusion-plans`);
  },
  startFusionPlans(
    workId: string,
    input: { prompt: string; refIds?: readonly string[] },
  ): Promise<StartFusionPlansView> {
    return request('POST', `/works/${workId}/fusion-plans`, input);
  },
  adoptFusionPlan(
    planId: string,
    ordinal: number,
  ): Promise<{
    plan: FusionPlanBatchView;
    previousPlanId: string | null;
    settings: WorkSettingsView;
  }> {
    return request('POST', `/fusion-plans/${planId}/adopt`, { ordinal });
  },
  discardFusionPlan(planId: string): Promise<FusionPlanBatchView> {
    return request('POST', `/fusion-plans/${planId}/discard`, {});
  },

  /**
   * 建档案。`mode='quick'` = 抽样快速建档（只读画像原料，每本书一次调用，分钟级）；
   * 缺省 = 逐章精抽（每章一次调用，小时级，证据齐全）。
   */
  startArchive(
    workId: string,
    source: 'reference' | 'own' = 'reference',
    resumeRunId?: string,
    mode: 'quick' | 'full' = 'full',
    incremental?: boolean,
  ): Promise<{
    taskId: string;
    runId?: string;
    totalChapters?: number;
    batchChapters?: number;
    source?: 'reference' | 'own';
    resumed?: boolean;
    mode?: 'quick';
    books?: number;
    skippedBooks?: number;
    /** C6 增量：本轮复用旧档案的章数（0 = 非增量轮 / 全是新章）。 */
    reusedChapters?: number;
  }> {
    return request('POST', `/works/${workId}/archives`, {
      ...(mode === 'quick' ? { mode: 'quick' } : {}),
      ...(source === 'own' ? { source } : {}),
      ...(resumeRunId === undefined ? {} : { resume_run_id: resumeRunId }),
      ...(incremental === true ? { incremental: true } : {}),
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
  confirmOutline(id: string): Promise<
    OutlineView & {
      readonly materialized?: MaterializeChaptersView;
      readonly cascade?: OutlineCascadeView;
    }
  > {
    return request('POST', `/outlines/${id}/confirm`);
  },
  /** 按当前生效的 L2 章纲补齐待写章节（幂等）：工作台没有章节时用它。 */
  materializeChapters(workId: string): Promise<MaterializeChaptersView> {
    return request('POST', `/works/${workId}/chapters/materialize`, {});
  },
  /**
   * 章纲补缺（2026-11-08）：把 L2 缺号区间按全书大纲补齐，完成后自动物化成章节。
   * `adjustNeighbors` 允许同时微调缺口前后各 1 章（只限还没有正文的章，走新版本 + 级联）。
   * 返回任务号——补缺是后台任务（每段一次模型调用），完成后刷新章节树即可见。
   */
  fillOutlineGaps(workId: string, adjustNeighbors = true): Promise<{
    readonly taskId: string;
    readonly ranges: readonly { readonly startNo: number; readonly count: number }[];
    readonly totalChapters: number;
    readonly totalGapChapters: number;
    readonly neighborCandidates: readonly number[];
  }> {
    return request('POST', `/works/${workId}/outlines/fill-gaps`, { adjustNeighbors });
  },
  /** 批量串行生成（FR-06.8）：连续或断档处已有正文的章号一次发起，落到**一条**任务上。 */
  startBatchGeneration(
    workId: string,
    chapterNos: readonly number[],
    idempotencyKey: string,
    options?: {
      /** true=批量每 5 章自动巡检并对问题章出待合并修订稿；false=批量期间不巡检；缺省=服务端按频率自动巡检。 */
      readonly autoAudit?: boolean;
    },
  ): Promise<{
    readonly taskId: string;
    readonly queued: readonly { chapterNo: number; generationId: string }[];
    readonly deduped: boolean;
  }> {
    return request(
      'POST',
      `/works/${workId}/chapters/batch-generations`,
      { chapterNos, ...(options?.autoAudit === undefined ? {} : { autoAudit: options.autoAudit }) },
      { 'idempotency-key': idempotencyKey },
    );
  },
  /** 一键把所选草稿定稿；服务端一个事务，任一章不行就整批不动。 */
  adoptChapters(workId: string, chapterIds: readonly string[]): Promise<{
    readonly adoptedCount: number;
    readonly skippedCount: number;
    readonly adopted: readonly { id: string; chapterNo: number; status: string; wordCount: number }[];
    readonly skipped: readonly { id: string; chapterNo: number }[];
  }> {
    return request('POST', '/chapters/adopt-batch', { workId, chapterIds });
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
  ): Promise<{
    batchId: string;
    taskId: string;
    /** 长篇分批改纲（S-05）：本次会逐批改动的章号区间。 */
    batches?: readonly { readonly startNo: number; readonly endNo: number }[];
  }> {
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
      if (!isLiveTaskStatus(detail.task.status) || Date.now() >= deadline) {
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

  // ── 大纲查资料（FR-24；#77–#80 + 设置卡片） ─────────────────────────────
  /** 触发一次查资料批（202）：手动触发不自动烧配额；queries 是作者手写查询词。 */
  startResearch(workId: string, input: { queries?: readonly string[]; prompt?: string } = {}): Promise<{ batchId: string; taskId: string }> {
    return request('POST', `/works/${workId}/research`, {
      ...(input.queries === undefined || input.queries.length === 0 ? {} : { queries: input.queries }),
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    });
  },
  getResearch(workId: string): Promise<{ batch: ResearchBatchView | null }> {
    return request('GET', `/works/${workId}/research`);
  },
  /** 逐条 keep/discard；idx 不属于本批时服务端整批 409 零副作用。 */
  decideResearchItems(batchId: string, decisions: readonly { idx: number; kept: boolean }[]): Promise<{ items: readonly { idx: number; kept: boolean }[] }> {
    return request('POST', `/research-batches/${batchId}/items-decide`, { decisions });
  },
  adoptResearch(batchId: string): Promise<{ batch: { batchId: string; status: string; brief: ResearchBriefView | null; adoptedAt: string | null } }> {
    return request('POST', `/research-batches/${batchId}/adopt`, {});
  },
  getResearchProviders(): Promise<ResearchProvidersView> {
    return request('GET', '/settings/research-providers');
  },
  saveResearchProvider(input: { provider: string; key?: string }): Promise<{ provider: string; hasKey: boolean; keyLast4: string | null }> {
    return request('PUT', '/settings/research-providers', {
      provider: input.provider,
      ...(input.key === undefined || input.key === '' ? {} : { key: input.key }),
    });
  },
  testResearchProvider(input: { provider: string; key?: string }): Promise<{ ok: boolean; provider: string; hits: number; latencyMs: number }> {
    return request('POST', '/settings/research-providers/test', {
      provider: input.provider,
      ...(input.key === undefined || input.key === '' ? {} : { key: input.key }),
    });
  },

  // ── 大纲核实（FR-24.1 二期；#81–#83）+ 建议查询（#84） ─────────────────
  /** 触发核实（202）：已确认章纲 → 抽断言 → 搜索取证 → 三态判定；裁决纯标记不自动改纲。 */
  startVerification(workId: string): Promise<{ verificationId: string; taskId: string }> {
    return request('POST', `/works/${workId}/research-verification`, {});
  },
  getVerification(workId: string): Promise<{ verification: VerificationView | null }> {
    return request('GET', `/works/${workId}/research-verification`);
  },
  /** 逐条 apply/ignore/waive；assertionId 不属于本批时服务端整批 409 零副作用。 */
  decideVerificationFindings(
    verificationId: string,
    decisions: readonly { assertionId: string; decision: 'apply' | 'ignore' | 'waive' }[],
  ): Promise<{ findings: readonly VerificationFindingView[] }> {
    return request('POST', `/research-verifications/${verificationId}/findings-decide`, { decisions });
  },
  /** bible 自动建议查询（实体名 + 题材词）；没有圣经时为空数组。 */
  getResearchSuggestions(workId: string): Promise<{ queries: readonly string[] }> {
    return request('GET', `/works/${workId}/research/suggestions`);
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
  /** 备份健康度（S-11）：只读账本，首页可以放心轮询。 */
  getBackupHealth(): Promise<BackupHealthView> {
    return request('GET', '/backups/health');
  },
  /**
   * 恢复演练（S-11）：恢复到临时库 → 校验表数/核心表 → 删库。
   * 不传 backupId 时演练最近一份；**不会覆盖正式数据**。
   */
  drillBackup(input: { backupId?: string; passphrase?: string } = {}): Promise<DrillReportView> {
    return request('POST', '/backups/drill', input);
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
  /**
   * #18 编辑设定条目：服务端复制新圣经版本，只对后续生成生效。
   *
   * 复制意味着**四张子表所有行的 id 都变了**（S-07）。`idMap` 是「旧 id → 新 id」，
   * 手里还握着旧 id 的地方（例如连续改同一行）要用它原地换掉，否则下一次写就是 409。
   */
  updateBibleEntity(
    workId: string,
    entity: BibleEntityKind,
    entityId: string,
    patch: Record<string, unknown>,
  ): Promise<{ bible: BibleView; entity: Record<string, unknown>; idMap?: BibleIdMapView }> {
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
  ): Promise<{ bible: BibleView; entity: Record<string, unknown>; idMap?: BibleIdMapView }> {
    return request('POST', `/works/${workId}/bible/${entity}`, input);
  },
  /** 删除设定条目：复制出新版本时跳过该行。 */
  deleteBibleEntity(workId: string, entity: BibleEntityKind, entityId: string): Promise<BibleView> {
    return request('DELETE', `/works/${workId}/bible/${entity}/${entityId}`);
  },
  /**
   * 角色声音卡（D4）：读当前状态 / 从最近 40 章正文重建。
   * 重建是派生缓存重建，不复制圣经版本，人物 id 不变。
   */
  getVoicePrints(workId: string): Promise<VoicePrintsView> {
    return request('GET', `/works/${workId}/voice-prints`);
  },
  rebuildVoicePrints(workId: string): Promise<VoicePrintsRebuildView> {
    return request('POST', `/works/${workId}/voice-prints/rebuild`, {});
  },
  /** 盲评（S-04）：配对隐藏来源；评分只提交左右选择，标签由服务端判定。 */
  listBlindReview(workId: string, input: { readonly limit?: number; readonly offset?: number } = {}): Promise<BlindReviewView> {
    const params = new URLSearchParams();
    params.set('limit', String(input.limit ?? 20));
    params.set('offset', String(input.offset ?? 0));
    return request('GET', `/works/${workId}/blind-review?${params.toString()}`);
  },
  saveBlindRating(
    workId: string,
    input: {
      readonly pairId: string;
      readonly leftRef: string;
      readonly rightRef: string;
      readonly winner: 'left' | 'right' | 'tie';
      readonly confidence?: 'low' | 'medium' | 'high';
      readonly durationMs?: number;
    },
  ): Promise<{ id: string; pairId: string; winner: string; createdAt: string }> {
    return request('POST', `/works/${workId}/blind-review/ratings`, input);
  },
  getBlindReviewReport(workId: string): Promise<BlindReviewReportView> {
    return request('GET', `/works/${workId}/blind-review/report`);
  },
  /** 叙事多样性（D7）：最近 10 章的开场/钩子分布与意象重合度。 */
  getNarrativeDiversity(workId: string): Promise<NarrativeDiversityView> {
    return request('GET', `/works/${workId}/narrative-diversity`);
  },
  /** D3 个人词表：回炼（扫最近章节的删除行为）/ 列表 / 裁决。 */
  proposePersonalLexicon(workId: string): Promise<PersonalLexiconProposeView> {
    return request('POST', `/works/${workId}/style-lexicon/propose`, {});
  },
  getPersonalLexicon(workId: string): Promise<PersonalLexiconView> {
    return request('GET', `/works/${workId}/style-lexicon`);
  },
  decidePersonalLexicon(
    workId: string,
    input: { readonly phrases: readonly string[]; readonly status: 'confirmed' | 'dismissed' },
  ): Promise<{ workId: string; updated: number; status: string }> {
    return request('POST', `/works/${workId}/style-lexicon/confirm`, input);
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
  options: {
    readonly lastEventId?: string;
    readonly signal?: AbortSignal;
    /** 每收到一个带 id 的帧回调一次：断线时调用方靠它拿到续传点（返回值只在正常结束时可用）。 */
    readonly onEventId?: (id: string) => void;
  } = {},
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
        if (id !== '') {
          lastId = id;
          options.onEventId?.(id);
        }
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
