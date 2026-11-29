/**
 * 创作域 API 运行时（S1-API-01）。
 *
 * 分层：
 * - 存储：`AuthoringStore`（作品/设置/参考书/档案/大纲/素材/全局设置）；
 * - 后台任务：解析/档案抽取/大纲生成统一落 tasks + task_steps，失败写四要素并暂停；
 * - 模型：仅在此层调用 ChatGateway（clarify/大纲/档案抽取），测试注入 FakeGateway；
 * - 嵌入：`NOVEL_FAKE_MODEL=1` 用确定性 hash；未配置时检索显式 degraded。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import {
  asSqlDb,
  createFakeGateway,
  createGatewayFromConfig,
  createHashEmbeddingProvider,
  createHttpRerankProvider,
  createOpenAiCompatibleEmbeddingProvider,
  createOpenAiCompatibleGateway,
  computeCostMicro,
  embedQuery,
  embedRefChunks,
  hybridSearch,
  importReferenceBook,
  extractArchive,
  parkOllamaEmbedding,
  isLocalChatBaseUrl,
  priceRuleFromRow,
  shouldParkEmbeddingForLocalWriter,
  mergeExtraction,
  recapFromJson,
  renderRecap,
  SEQUEL_RECAP_BATCH_CHAPTERS,
  SEQUEL_THREADS_BATCH_CHAPTERS,
  computeStyleMetrics,
  normalizeAsciiPunctuation,
  inspectKeyShape,
  VECTOR_COLUMN_DIM,
  buildQuickArchiveUserPrompt,
  QUICK_ARCHIVE_SYSTEM_PROMPT,
  parseArchiveJson,
  parseJsonPayload,
  resolveTaskPrompt,
  sampledExtraction,
  createFakeResearchSearcher,
  createResearchSearcher,
  // C6 增量抽取：判重规划 + 文风抽样档位 + 正文哈希
  chapterBodyHash,
  planIncrementalExtraction,
  styleSampleStrideFor,
  type IncrementalVerdict,
  type ArchiveExtraction,
  type ChatGateway,
  type EmbeddingProvider,
  type ExtractionOutage,
  type ExtractionStepReceipt,
  type ResearchSearcher,
  type ResearchSearchHit,
  type SequelRecap,
} from '@novel/ai-engine';
import {
  L4_FUSION_PLAN_TEMPLATE_V1,
  L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
  L4_SEQUEL_RECAP_TEMPLATE_V1,
  L4_SEQUEL_SUMMARY_TEMPLATE_V1,
  L4_SEQUEL_THREADS_TEMPLATE_V1,
  L4_OUTLINE_EXPAND_TEMPLATE_V1,
  L4_OUTLINE_REFINE_TEMPLATE_V1,
  L4_OUTLINE_TEMPLATE_V2,
  renderTemplate,
  STYLE_PRESETS,
  stylePresetById,
} from '@novel/prompt-kit';
import { buildStyleDashboard, type StyleDashboard } from './style-dashboard';
import {
  MAX_REFS_PER_WORK,
  MODEL_SLOT_KIND,
  MODEL_SLOT_LABELS,
  MODEL_SLOT_REQUIRED_CAPABILITIES,
  MODEL_SLOT_TASKS,
  MODEL_SLOT_TYPES,
  MODEL_TASK_LABELS,
  MODEL_TASK_TYPES,
  OUTLINE_CANDIDATE_COUNT_MAX,
  OUTLINE_CANDIDATE_COUNT_MIN,
  RESEARCH_DEFAULT_PROVIDER,
  RESEARCH_PROVIDERS,
  RESEARCH_PROVIDER_LABELS,
  RESEARCH_PROVIDER_REQUIRES_KEY,
  RESEARCH_RESULTS_PER_QUERY,
  RESEARCH_QUERY_TIMEOUT_MS,
  VERIFY_DECISIONS,
  defaultEmbeddingTimeoutMs,
  isLocalBaseUrl,
  normalizeChapterWordTarget,
  refFileNameFor,
  resolveChatSampling,
  type ChatSampling,
  type ModelSlotSelection,
  type ModelSlotType,
  type ModelTaskType,
  type RefFileFormat,
  type ResearchBrief,
  type ResearchProvider,
  type VerifyDecision,
} from '@novel/shared-types';
import { hashFile, tidyRefFiles, type RefTidyReport } from './ref-files';
import {
  createAuthoringStore,
  createPoolExecutor,
  createPromptStore,
  createRepositories,
  type ArchiveInput,
  type ArchiveRecord,
  type AuthoringStore,
  type KeyVault,
  type BibleEntity,
  type BibleRecord,
  type MaterializeChaptersResult,
  type OutlineCascadeResult,
  type MaterialRecord,
  type OutlineCandidate,
  type OutlineCandidateBatchRecord,
  type OutlineChapterInput,
  type OutlineDetailRecord,
  type OutlineRecord,
  type ModelConfigRecord,
  type WorkDeleteSnapshot,
  type Page,
  type PgPool,
  type FusionRefExclusion,
  type RefChapterRecord,
  type RepositorySet,
  type WorkDetailRecord,
  type WorkListRecord,
  type WorkSettingsRecord,
} from '@novel/storage';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { callModel } from '../ai/model-call';
import { resolveChatModel, resolveEmbeddingModel } from '../models/resolver';
import { resolveEmbeddingProvider, embeddingTimeoutMs } from '../models/embedding-factory';
import { backfillRefProfiles, buildRefProfile } from './ref-profile';
import { runRefIngest } from './ref-ingest';
import { asRecord, asRecords } from '../lib/as-record';
import { ApiError, limitError, notFoundError, validationError } from '../api/errors';
import { advanceWorkState } from './work-state';
import { createTaskHeartbeat } from '../tasks/heartbeat';
import {
  getSharedResourceScheduler,
  installLocalWriterLeaseHook,
  setEmbeddingParkProvider,
} from '../tasks/resource-scheduler';
import { taskResumers } from '../tasks/task-resumers';
import { parseExperiments } from './experiments';
import { createTaskExecutor } from '../tasks/task-executor';
import {
  generateOutline,
  levelShapeHint,
  missingFieldsHint,
  renderOutlineSystem,
  type GeneratedOutline,
  type OutlineContextParts,
} from './outline-job';
import { recallReferencePassages } from '../chapter/ref-recall';
import { generateL2Series, volumesOf, volumeForBatch } from './outline-l2';
import {
  FILL_GAP_TOTAL_MAX,
  buildNeighborPatchBlock,
  buildOutlineFillGapBlock,
  neighborWindowNos,
  parseNeighborPatches,
  planOutlineGaps,
  toAnchor,
  type NeighborPatch,
  type OutlineAnchor,
  type OutlineGapRange,
} from './outline-fill-gaps';
import {
  L0_REQUIRED_FIELDS,
  OUTLINE_REFERENCE_DIGEST_MAX_CHARS,
  OUTLINE_REFERENCE_EXCERPTS_MAX_CHARS,
  buildCurrentOutlineText,
  buildOutlineRangeBlock,
  buildParentOutlineText,
  buildReferenceDigest,
  buildReferenceExcerpts,
  buildSequelBriefBlock,
  isEnglishOnlyOutlineOutput,
  normalizeOutlinePrompt,
  outlineCandidateDiversity,
  pickOutlineAngles,
  resolveCandidateChapterCount,
  resolvePlannedChapterTotal,
  type OutlineLevel,
  type OutlineReferenceArchive,
} from './outline-candidates';
import {
  mergeRefineResults,
  outlineChaptersForPrompt,
  planRefineBatches,
  untouchedChaptersIdentical,
  type RefineBatchUpdate,
} from './outline-refine-batches';
import type { FusionPlanItem, FusionPlanRecord } from '@novel/storage';
import { runSequelAnalyze, SEQUEL_LEDGER_WINDOW, SEQUEL_SUMMARY_BATCH } from './sequel-analyze';
import {
  FUSION_ORIENTATIONS,
  FUSION_PLAN_COUNT,
  buildFusionCatalog,
  buildFusionPlanBlock,
  explainFusionExclusions,
  normalizeFusionPrompt,
  parseFusionPlanOutput,
  validateFusionPlan,
} from './fusion-plans';
import {
  RESEARCH_DISTILL_SYSTEM,
  RESEARCH_QUERY_SYSTEM,
  VERIFY_EXTRACT_SYSTEM,
  VERIFY_JUDGE_SYSTEM,
  buildBrief,
  buildDistillUser,
  buildQueryDerivationUser,
  buildSuggestedQueries,
  buildVerifyExtractUser,
  buildVerifyJudgeUser,
  capResearchBlock,
  dedupeByUrl,
  mergeResearchQueries,
  parseResearchBrief,
  parseResearchQueries,
  parseVerificationAssertions,
  parseVerificationFindings,
  renderResearchBrief,
  researchFingerprint,
  sanitizeQuery,
  validateBrief,
  type ParsedVerificationFinding,
} from './research';
import { extractKeyword } from '../chapter/rule-context';

export { L0_REQUIRED_FIELDS } from './outline-candidates';

/**
 * 账本 → 续写约束块里的文本。
 * 没有账本时给空串：`renderRecap` 的兜底那句（"从本段开始建立"）是说给续写分析听的，
 * 出现在大纲提示词里会让模型以为可以自行编一份前情。
 */
function renderRecapFor(recap: SequelRecap | null): string {
  return recap === null ? '' : renderRecap(recap);
}

// MAX_REF_WORDS 已随 ref_parse 流水线搬到 authoring/ref-ingest.ts（唯一的字数上限事实源）。
/** 单次档案抽取的章节上限（超出的章节留到下次运行，避免一次抽整本烧钱）。 */
export const MAX_ARCHIVE_CHAPTERS = 200;
/**
 * 抽样快速建档：一次最多几本书。
 *
 * 抽样是「先给个打底」，一本一次调用（本机 9B 约 1–3 分钟）。3 本 ≈ 3–9 分钟，
 * 超过这个量就该走逐章精抽（或分批），否则「快速」二字名不副实。
 */
export const QUICK_ARCHIVE_MAX_BOOKS = 3;
/** 抽样建档单次输出上限：12 人物 + 15 关系 + 12 世界观 + 梗概，6000 token 留足余量。 */
export const QUICK_ARCHIVE_MAX_TOKENS = 6_000;
/**
 * L2 修订的基线长度上限（字符）。
 * 12k 只够 ~60 章；本机 24k 上下文的模型能容纳 ~24k 字符的基线 + 提示词。
 * 超过就明确拒绝（见 startOutlineRefinement），避免截断后采用时丢章。
 */
export const OUTLINE_REFINE_L2_MAX_CHARS = 24_000;
// MAX_REFS_PER_WORK 已上移 shared-types：界面「最多 10 本」那句文案与服务端校验必须同一个数。

/** 圣经四大实体（路由与运行时共用的唯一口径）。 */
const BIBLE_ENTITIES: readonly BibleEntity[] = ['characters', 'world', 'timeline', 'foreshadows'];

export type GatewayKind = 'clarify' | 'outline' | 'archive' | 'research';

export interface OutlineCandidateInput {
  readonly level?: OutlineLevel;
  readonly count?: number;
  readonly prompt?: string;
  readonly refIds?: readonly string[];
  readonly baseOn?: string | null;
}

export type OutlineRefineMode = 'complete' | 'revise' | 'elaborate';

export interface OutlineRefinementInput {
  readonly feedback?: string;
  readonly mode?: OutlineRefineMode;
  readonly refIds?: readonly string[];
}

export interface OutlineExpansionInput {
  readonly feedback?: string;
  readonly refIds?: readonly string[];
}

const OUTLINE_REFINE_MODE_LABELS: Readonly<Record<OutlineRefineMode, string>> = {
  complete: '只补全',
  revise: '按建议修改',
  elaborate: '修改并细化',
};

const OUTLINE_REFINE_MODE_DIRECTIVES: Readonly<Record<OutlineRefineMode, string>> = {
  complete: '只填缺失或空字段，不改变已填内容；不新增剧情。',
  revise: '只改建议涉及的部分，其余保持原样；做最小改动。',
  elaborate: '落实建议，并在当前层级内补足因果与可执行细节（事件、信息增量、章功能与目标字数）；细化不是堆反转或堆事件。',
};

export type { StyleDashboard, StyleDashboardConflict, StyleDashboardFusionPlan } from './style-dashboard';

export interface AuthoringRuntimeOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly pool: PgPool | null;
  /** 按用途取网关；返回 null = 未配置（调用方返回 E_KEY_MISSING）。 */
  readonly gatewayFactory?: (kind: GatewayKind) => ChatGateway | null;
  readonly embedding?: EmbeddingProvider;
  /**
   * 真删除作品后清理外部资源（S2-API-03：远端记忆文件）；失败不阻断删除。
   * 第二个参数是删除事务里取出的快照——作品行与设置行已物理删除，钩子不能再回库读配置。
   */
  readonly onWorkDeleted?: (workId: string, snapshot: WorkDeleteSnapshot) => Promise<void>;
  readonly store?: AuthoringStore;
  /** KeyVault（S2-API-01）：无 gatewayFactory 时按 model_configs 选模型并解 Key。 */
  readonly vault?: KeyVault;
  /** 查资料搜索适配器注入缝（测试 0 真实网络）；缺省按 fakeModel/真实适配器装配。 */
  readonly researchSearcherFactory?: (
    provider: ResearchProvider,
    options: { readonly apiKey?: string; readonly timeoutMs?: number },
  ) => ResearchSearcher;
}

export interface ClarifyMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface SearchResultItem {
  readonly kind: 'ref' | 'bible' | 'material';
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly score: number | null;
  readonly source: Record<string, unknown>;
}

export interface AuthoringRuntime {
  readonly store: AuthoringStore | null;

  listWorks(input: {
    status?: string;
    q?: string;
    includeArchived?: boolean;
    cursor?: string;
    limit?: number;
  }): Promise<Page<WorkListRecord>>;
  createWork(input: { title: string; genre?: string | null; targetLength?: number | null }): Promise<{
    work: WorkDetailRecord & { progress: Record<string, unknown> };
    settings: WorkSettingsRecord;
  }>;
  getWork(id: string): Promise<Record<string, unknown>>;
  updateWork(id: string, rowVersion: number, patch: Record<string, unknown>): Promise<WorkDetailRecord>;
  archiveWork(id: string, archived: boolean): Promise<WorkDetailRecord>;
  /** 作品状态机用户动作：创作中 → 已完成 / 已完成 → 创作中（PRD §9.2）。 */
  completeWork(id: string): Promise<WorkDetailRecord>;
  reopenWork(id: string): Promise<WorkDetailRecord>;
  /** 确认某一版档案，并顺带把作品从草稿推进到规划中。 */
  confirmArchive(
    archiveId: string,
    confirmed: boolean,
  ): Promise<{ archive: ArchiveRecord; workStatusTransitioned: boolean }>;
  deleteWork(id: string, confirm: unknown, rowVersion: number): Promise<{ deleted: true }>;

  getWorkSettings(workId: string): Promise<WorkSettingsRecord>;
  updateWorkSettings(workId: string, patch: Record<string, unknown>): Promise<Record<string, unknown>>;

  listRefs(workId: string): Promise<Record<string, unknown>>;
  /** 素材池清单：全库的书 + 是否已挂在本作品上（挂载入口用）。 */
  listRefLibrary(
    workId: string,
    input?: { q?: string; limit?: number; offset?: number },
  ): Promise<Record<string, unknown>>;
  /** 全库素材池清单（不需要作品上下文，参考书总览用）：带挂载作品数、向量块数与挂载着它的作品 id。 */
  listRefPool(
    input?: { q?: string; limit?: number; offset?: number },
  ): Promise<Record<string, unknown>>;
  /** 把库里的参考书文件改成「书名-<哈希前8位>」的可读名（默认 dry-run，只出计划）。 */
  tidyRefFiles(input?: { apply?: boolean }): Promise<RefTidyReport>;
  /** 把库里已有的书挂到本作品（不重传、不重解析；已 ready 的书零成本）。 */
  attachRef(workId: string, refId: string): Promise<Record<string, unknown>>;
  /**
   * 新建向导第 2 步的参考书推荐：书籍画像向量一次精确扫描（0052_ref_profiles）。
   * 只返回 ready、未挂载、非续写源书的书；画像未建齐时后台补齐并在响应里给进度口径。
   */
  recommendRefs(
    workId: string,
    input: { query: string; genre?: string; limit?: number },
  ): Promise<Record<string, unknown>>;
  /** 画像建设进度（不触发嵌入，不返回书名与正文）。 */
  getRefProfileStatus(): Promise<Record<string, unknown>>;
  createRef(input: {
    workId: string;
    filePath: string;
    fileName: string;
    sizeBytes: number;
    title?: string;
  }): Promise<Record<string, unknown>>;
  /** 解析一本书。书已在库里 ready 时直接复用，不重跑解析/嵌入。 */
  startRefParse(workId: string, refId: string): Promise<{ taskId: string | null; reused?: boolean }>;
  listRefChapters(refId: string, input: { cursor?: string; limit?: number }): Promise<Page<RefChapterRecord>>;
  /**
   * 续写分析（FR-12 增强）：逐章梗概 → 前情账本 → 未回收线索，三段边做边落库。
   * 单次运行有章数上限（默认 40 章），没扫完的下一轮继续——一本 200 章的书不可能一次跑完。
   */
  startSequelAnalyze(
    workId: string,
    input?: { readonly summaryBudget?: number },
  ): Promise<{
    taskId: string;
    pendingChapters: number;
    chapterCount: number;
    nextChapterNo: number;
    analyzedThroughChapterNo: number;
  }>;
  /** 续写进度与三本账的当前状态（界面据此决定「还能再跑一轮吗」「有几条坑待确认」）。 */
  getSequelProgress(workId: string): Promise<Record<string, unknown>>;
  /**
   * 确认线索草稿（只产一个圣经版本）。不传 ids = 确认当前全部未确认草稿。
   * 逐条走通用 `updateBibleEntity` 会每确认一条克隆一本圣经，且克隆行的 id 变了——
   * 第二条起必然 409，所以批量动作必须有专门入口。
   */
  confirmSequelThreads(
    workId: string,
    ids?: readonly string[],
  ): Promise<{ confirmed: number; bibleVersion: number; remaining: number }>;

  /**
   * 仿写：一次生成三份融合方案（文风锚定 / 结构复刻 / 设定移植），作者选定一份后长期生效。
   * 返回里必带 `excluded`：作者勾选与实际参与的书不一致时，原因要当场说清。
   */
  startFusionPlans(
    workId: string,
    input?: { readonly prompt?: string; readonly refIds?: readonly string[] },
  ): Promise<{
    planId: string;
    taskId: string;
    effectiveRefIds: readonly string[];
    excluded: readonly FusionRefExclusion[];
  }>;
  /** 方案现状：最近一批、当前生效的一份、真实参与集合与被截断的书。 */
  getFusionPlans(workId: string): Promise<Record<string, unknown>>;
  /**
   * 文风仪表盘（P0-1 / P1-4 / P1-5）：聚合「风格卡 / 仿写强度 / 检索规划 / 融合方案」
   * 四套文风旋钮的当前生效态，并暴露冲突与 avoid 静默兜底两类告警。只读，不改生成行为。
   */
  resolveStyleDashboard(workId: string): Promise<StyleDashboard>;
  /** 采用某一份方案：同时把建议的仿写强度落进 `work_settings.imitation_strength`。 */
  adoptFusionPlan(
    planId: string,
    ordinal: number,
  ): Promise<{ plan: FusionPlanRecord; previousPlanId: string | null; settings: WorkSettingsRecord }>;
  /** 放弃这批方案（待选 → expired）；已生效的不能放弃，只能换一批。 */
  discardFusionPlan(planId: string): Promise<FusionPlanRecord>;
  /** 从作品上摘书；若这是最后一个挂载，连带删除库中书与文件。 */
  deleteRef(workId: string, refId: string): Promise<{ deleted: true; detached: boolean }>;
  /** 只解除挂载、保留库中书（素材池的书摘下来后仍可被别的作品挂）。 */
  detachRef(workId: string, refId: string): Promise<{ refId: string; detached: true; otherWorks: number }>;
  /** 开关某本书是否参与融合（PRD FR-05 的「参考书数量」在这里成为真约束）。 */
  setRefParticipate(workId: string, refId: string, participate: boolean): Promise<Record<string, unknown>>;

  /**
   * 抽档案。`source='reference'`（默认）从参与融合的参考书抽；
   * `source='own'` 从本作品自己的章节（当前版本）抽——新写长篇时先给自己建档案，不必先挂参考书。
   * `incremental`（C6）：只抽新增章与改动 >20% 的章，没变过的章复用上一轮档案（按收据上的
   * 正文哈希/版本 id 判）；全部复用时本轮零模型调用、不产生新档案版本。
   */
  startArchiveExtraction(
    workId: string,
    options?: {
      readonly source?: 'reference' | 'own';
      readonly resumeRunId?: string;
      readonly incremental?: boolean;
    },
  ): Promise<{
    taskId: string;
    runId: string;
    /** 本次来源下可抽的章节总数（不只是一批）。 */
    totalChapters: number;
    /** 本次实际处理的章节数（受单次上限约束）。 */
    batchChapters: number;
    source: 'reference' | 'own';
    resumed: boolean;
    /** C6 增量：本轮判为「复用旧档案」的章数；非增量轮为 0。 */
    reusedChapters: number;
  }>;
  /**
   * 抽样快速建档：只读画像原料（书名+章节标题+节选），每本书一次调用产出档案草案。
   * 只做参考书（本作品自有正文没有画像原料）；要做逐章精抽走 `startArchiveExtraction`。
   */
  startQuickArchiveExtraction(workId: string): Promise<{
    taskId: string;
    mode: 'quick';
    /** 本次实际建了几本书（受 QUICK_ARCHIVE_MAX_BOOKS 约束）。 */
    books: number;
    /** 参与融合但因上限没进本次的书数（提示作者再点一次或走逐章精抽）。 */
    skippedBooks: number;
  }>;
  /** 最近一次抽取运行；`remainingChapters > 0` 表示还能继续。 */
  getLatestArchiveExtraction(workId: string): Promise<{
    run: Record<string, unknown> | null;
    source: 'reference' | 'own' | null;
    remainingChapters: number;
  }>;
  getExtractionRun(runId: string): Promise<{ run: Record<string, unknown>; steps: readonly Record<string, unknown>[] }>;
  listEntityProposals(workId: string): Promise<{ items: readonly Record<string, unknown>[] }>;
  decideEntityProposal(
    id: string,
    decision: 'approve' | 'reject',
    patch?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** 批量批准只产一个圣经版本（见存储层同名方法）。 */
  decideEntityProposals(
    ids: readonly string[],
    decision: 'approve' | 'reject',
  ): Promise<Record<string, unknown>>;
  getLatestArchive(workId: string, refId?: string | null): Promise<ArchiveRecord>;
  /** 自有稿件档案的最新版本（不依赖 ref_id=null 的全局最新）。 */
  getLatestOwnArchive(workId: string): Promise<ArchiveRecord>;
  /** 每本参考书的最新档案（按书分档）。 */
  listArchives(workId: string): Promise<Record<string, unknown>>;
  saveArchiveVersion(
    workId: string,
    archiveId: string,
    rowVersion: number,
    input: ArchiveInput,
  ): Promise<ArchiveRecord>;

  getBible(workId: string): Promise<BibleRecord>;
  updateBibleEntity(
    workId: string,
    entity: BibleEntity,
    entityId: string,
    patch: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  createBibleEntity(
    workId: string,
    entity: BibleEntity,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  deleteBibleEntity(workId: string, entity: BibleEntity, entityId: string): Promise<BibleRecord>;

  listOutlines(workId: string, level?: 'L0' | 'L1' | 'L2'): Promise<Record<string, unknown>>;
  createOutline(
    workId: string,
    input: {
      level: 'L0' | 'L1' | 'L2';
      baseOn?: string;
      payload?: Record<string, unknown>;
      chapters?: readonly OutlineChapterInput[];
    },
  ): Promise<{ outlineId: string | null; taskId: string | null }>;
  getOutline(id: string, input: { chapterCursor?: string; chapterLimit?: number }): Promise<OutlineDetailRecord>;
  updateOutline(id: string, input: { payload?: Record<string, unknown>; chapters?: readonly OutlineChapterInput[] }): Promise<OutlineRecord>;
  /**
   * 确认某一级大纲。确认 L2 时返回值额外带两件后果：
   * `cascade`（标脏/解绑/改绑的章数）与 `materialized`（按新章纲补齐出来的章）。
   */
  confirmOutline(id: string): Promise<
    OutlineRecord & {
      cascade?: OutlineCascadeResult;
      materialized?: MaterializeChaptersResult;
    }
  >;
  /**
   * 按当前生效的 L2 章纲补齐待写章节（幂等，只补缺失章号）。
   *
   * PRD 9.2 里「章纲确认」就是作品进入创作中的触发条件，工作台不该是空的；
   * 确认路由自动跑一次，作者也能用 `POST /works/:id/chapters/materialize` 补历史作品。
   */
  materializeChapters(workId: string): Promise<MaterializeChaptersResult>;
  /**
   * 章纲补缺（2026-11-08）：把已确认 L2 的**缺号区间**按全书大纲补齐，完成后自动物化成章节。
   *
   * 只插缺失章号（`appendOutlineChapters` 是 DO NOTHING，绝不覆盖已有章纲）、不改已写章节的绑定；
   * 生成时钉死「围绕 L0 主题/冲突/结局、衔接前后章纲、不提前完成本卷核心事件」
   * （见 `buildOutlineFillGapBlock`）。缺号超过 `FILL_GAP_TOTAL_MAX` 章时拒绝——那种规模
   * 说明章纲要整体重做，「补」已经救不回来。
   */
  fillOutlineGaps(
    workId: string,
    options?: { readonly adjustNeighbors?: boolean },
  ): Promise<{
    readonly taskId: string;
    readonly ranges: readonly OutlineGapRange[];
    readonly totalChapters: number;
    readonly totalGapChapters: number;
    /** 允许微调的相邻章号（窗口内且还没有正文）；不开启微调时为空数组。 */
    readonly neighborCandidates: readonly number[];
  }>;
  regenerateOutline(id: string): Promise<{ outlineId: string; version: number }>;
  /** 大纲候选：一次生成 N 份，作者选定后才落 outlines 草稿。 */
  startOutlineCandidates(
    workId: string,
    input: OutlineCandidateInput,
  ): Promise<{ batchId: string; taskId: string }>;
  listOutlineCandidates(
    workId: string,
    input: { level?: OutlineLevel; batchId?: string },
  ): Promise<{ batch: OutlineCandidateBatchRecord | null }>;
  selectOutlineCandidate(
    batchId: string,
    ordinal: number,
  ): Promise<{ batch: OutlineCandidateBatchRecord; outline: OutlineRecord }>;
  /** 基于某份当前大纲生成一份修订候选（kind='refine'）。 */
  startOutlineRefinement(
    outlineId: string,
    input: OutlineRefinementInput,
  ): Promise<{
    batchId: string;
    taskId: string;
    /** 分批改纲（S-05）时本次会逐批改动的章号区间；单次调用没有这个字段。 */
    batches?: readonly { readonly startNo: number; readonly endNo: number }[];
  }>;
  listOutlineRefinements(outlineId: string): Promise<{ batch: OutlineCandidateBatchRecord | null }>;
  /** 把已确认的 L0/L1 展开为下一级（L1/L2）候选。 */
  startOutlineExpansion(
    outlineId: string,
    input: OutlineExpansionInput,
  ): Promise<{ batchId: string; taskId: string }>;
  listOutlineExpansions(outlineId: string): Promise<{ batch: OutlineCandidateBatchRecord | null }>;
  discardOutlineCandidate(batchId: string): Promise<OutlineCandidateBatchRecord>;

  /**
   * 大纲查资料（FR-24 / ADR-25；接口 #77–#80）：触发 → 派生查询 → 搜索 → 蒸馏 → 裁决 → 采纳。
   * 默认关闭、永不作大纲闸门；失败只落本任务（EX-27），未配置提供商不假跑（EX-28）。
   */
  startResearch(
    workId: string,
    input: { readonly queries?: readonly string[]; readonly prompt?: string },
  ): Promise<{ batchId: string; taskId: string }>;
  getResearch(workId: string): Promise<Record<string, unknown>>;
  decideResearchItems(
    batchId: string,
    decisions: readonly { readonly idx: number; readonly kept: boolean }[],
  ): Promise<Record<string, unknown>>;
  adoptResearch(batchId: string): Promise<Record<string, unknown>>;
  /** 设置页查资料卡片：提供商安全视图（hasKey/last4）+ 当前选择。 */
  getResearchProviders(): Promise<Record<string, unknown>>;
  saveResearchProvider(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  testResearchProvider(input: Record<string, unknown>): Promise<Record<string, unknown>>;

  /**
   * 大纲核实（FR-24.1 二期；接口 #81–#83）：已确认章纲 → 抽现实断言 → 搜索取证 →
   * 判一致/不一致/存疑 → 作者逐条 apply/ignore/waive。不自动改纲（裁决纯标记）。
   */
  startVerification(workId: string): Promise<{ verificationId: string; taskId: string }>;
  getVerification(workId: string): Promise<Record<string, unknown>>;
  decideVerificationFindings(
    verificationId: string,
    decisions: readonly { readonly assertionId: string; readonly decision: string }[],
  ): Promise<Record<string, unknown>>;
  /** bible 自动建议查询（二期）：实体名 + 题材词，供手写查询一键带入。 */
  getResearchSuggestions(workId: string): Promise<{ queries: readonly string[] }>;

  /**
   * 改纲提案（契约 §6.3 #44 / FR-06.4）：智能体提议 → 用户确认 → 更新后续章纲 → 继续。
   * `decideOutlineChange` 的 decision 是 accept/partial/reject；partial 必须带作者改过的章纲。
   */
  createOutlineChange(
    workId: string,
    input: {
      proposedAtChapter?: number | null;
      original: readonly OutlineChapterInput[];
      proposed: readonly OutlineChapterInput[];
      affectedFromChapter: number;
      affectedToChapter: number;
    },
  ): Promise<Record<string, unknown>>;
  listOutlineChanges(workId: string, status?: string): Promise<Record<string, unknown>>;
  decideOutlineChange(
    id: string,
    decision: string,
    applied?: readonly OutlineChapterInput[],
  ): Promise<Record<string, unknown>>;

  clarify(workId: string, messages: readonly ClarifyMessage[]): Promise<Record<string, unknown>>;

  listMaterials(input: {
    workId: string;
    kind?: string;
    tags?: readonly string[];
    cursor?: string;
    limit?: number;
  }): Promise<Page<MaterialRecord>>;
  createMaterial(input: Record<string, unknown>): Promise<MaterialRecord>;
  getMaterial(id: string): Promise<MaterialRecord>;
  updateMaterial(id: string, patch: Record<string, unknown>): Promise<MaterialRecord>;
  deleteMaterial(id: string): Promise<{ deleted: true }>;

  search(input: {
    workId: string;
    q: string;
    kinds?: readonly string[];
    k?: number;
    /** 只搜这些参考书（仍会与「本作品挂着的书」取交集，不能越权搜别人的书）。 */
    refIds?: readonly string[];
  }): Promise<{ items: readonly SearchResultItem[]; degraded: boolean; routes: Record<string, unknown> }>;

  getAppSettings(): Promise<Record<string, unknown>>;
  putAppSettings(patch: Record<string, unknown>): Promise<Record<string, unknown>>;

  /** 设置页：一次性模型连通性测试（Key 只在内存中使用，不落库）。 */
  testModel(input: {
    kind: 'chat' | 'embedding' | 'rerank';
    provider?: string;
    baseUrl: string;
    model: string;
    /** `rerank` 本地服务通常无鉴权，允许空串。 */
    key: string;
  }): Promise<{
    ok: true;
    kind: 'chat' | 'embedding' | 'rerank';
    model: string;
    provider: string;
    latencyMs: number;
  }>;

  /** 模型管理（S2-API-01）：列表/保存/测试已保存配置/删除。 */
  listModels(): Promise<{ items: readonly Record<string, unknown>[] }>;
  /** 任务主备模型路由（S2-API-02）。 */
  listModelRoutes(): Promise<{ items: readonly Record<string, unknown>[] }>;
  saveModelRoute(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 五槽“模型编制”：选择写入 model_routes，并回读解析后的模型信息。 */
  getModelSlots(): Promise<Record<string, unknown>>;
  saveModelSlots(input: ModelSlotSelection): Promise<Record<string, unknown>>;
  /** 价目表（手工录入；成本看板/预算的唯一价格源）。 */
  listPrices(): Promise<{ items: readonly Record<string, unknown>[] }>;
  savePrice(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  saveModel(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  testModelById(id: string): Promise<Record<string, unknown>>;
  deleteModel(id: string): Promise<{ deleted: true }>;

  /** 等待所有后台任务结束（测试/优雅退出用）。 */
  drain(): Promise<void>;
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'E_TASK_UNIT_FAILED';
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseJsonObject(text: string): Record<string, unknown> {
  // P1-3：统一抽取（旧实现用 lastIndexOf('}')，JSON 后跟解释时会切坏）。
  return parseJsonPayload(text, { expect: 'object' }) as Record<string, unknown>;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function evidenceOf(value: unknown): { chapterNo: number; quote?: string } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.chapterNo !== 'number') return null;
  return typeof row.quote === 'string'
    ? { chapterNo: row.chapterNo, quote: row.quote }
    : { chapterNo: row.chapterNo };
}

/** 把已落库的档案还原成抽取结果，供断点续跑与上一批结果合并（避免新版本只剩最后一批）。 */
function archiveAsExtraction(archive: ArchiveRecord): ArchiveExtraction {
  return {
    plotSummary: archive.plotSummary,
    characters: archive.characters.map((character) => ({
      name: character.name,
      aliases: asStringArray(character.aliases),
      role: character.role,
      identity: character.identity,
      traits: character.traits,
      speech: character.speech,
      firstChapterNo: character.firstChapterNo,
      confidence: character.confidence,
      evidence: evidenceOf(character.evidence),
    })),
    relations: archive.relations.map((relation) => ({
      fromName: relation.fromName,
      relation: relation.relation,
      toName: relation.toName,
      confidence: relation.confidence,
      evidence: evidenceOf(relation.evidence),
    })),
    world: archive.world.map((item) => ({
      name: item.name,
      rule: item.rule,
      taboo: item.taboo,
      evidence: evidenceOf(item.evidence),
    })),
    style:
      archive.style === null
        ? null
        : {
            pov: archive.style.pov,
            paragraphRhythm: archive.style.paragraphRhythm,
            features: asStringArray(archive.style.features),
            samples: asStringArray(archive.style.samples),
            metaphorDensity: archive.style.metaphorDensity,
            idiomDensity: archive.style.idiomDensity,
          },
  };
}

function validateRefCount(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_REFS_PER_WORK) {
    throw limitError(`参考书数量必须在 1–${String(MAX_REFS_PER_WORK)} 之间（当前 ${String(value)}）`);
  }
  return parsed;
}

/** 查资料提供商入参校验（设置卡片保存/连通测试共用）。 */
function parseResearchProvider(value: unknown): ResearchProvider {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!(RESEARCH_PROVIDERS as readonly string[]).includes(raw)) {
    throw validationError(`provider 必须是 ${RESEARCH_PROVIDERS.join('/')}`);
  }
  return raw as ResearchProvider;
}

/** 作品状态机失败 → 409（§6.1 口径）；作品不存在单独折成 404，不混进状态冲突。 */
const workStateErrors = {  conflict(message: string, detail?: Record<string, unknown>): ApiError {
    return new ApiError(409, 'E_STATE_CONFLICT', message, detail);
  },
  notFound(message: string): ApiError {
    return new ApiError(404, 'E_NOT_FOUND', message);
  },
};

/**
 * 任务内模型调用的统一挂钩：取消判定 + 计量 + 事件。
 *
 * 大纲族（候选/修订/展开）与抽样建档共用这一套：都从 `ai/model-call` 的 `callModel` 走，
 * 与主笔同一条口径（角色缺省记 writer——这些是主笔模型的规划侧调用；查资料记 research）。
 * 取消必须看库里状态：执行器跑在内存里，任务被取消后不查就会把这一轮白烧完。
 */
function taskModelHooks(input: {
  readonly scene: string;
  readonly workId: string;
  readonly taskId: string;
  readonly model: string;
  readonly repos: RepositorySet;
  readonly logger: Logger;
  readonly role?: 'writer' | 'research';
}): {
  scene: string;
  isCancelled: () => Promise<boolean>;
  recordUsage: (usage: {
    readonly tokensIn: number;
    readonly tokensOut: number;
    readonly cacheHitInputTokens: number;
  }) => Promise<void>;
  onEvent: (event: {
    readonly level: 'info' | 'warn' | 'error';
    readonly message: string;
    readonly detail?: Record<string, unknown>;
  }) => void;
} {
  return {
    scene: input.scene,
    isCancelled: async () => {
      const current = await input.repos.tasks.getById(input.taskId).catch(() => null);
      return current?.status === 'cancelled';
    },
    recordUsage: async (usage) => {
      if (usage.tokensIn <= 0 && usage.tokensOut <= 0) return;
      const priceRow = await input.repos.prices.resolve(input.model, new Date()).catch(() => null);
      await input.repos.usage.record({
        workId: input.workId,
        taskId: input.taskId,
        role: input.role ?? 'writer',
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        cacheHitInputTokens: usage.cacheHitInputTokens,
        cacheMissInputTokens: Math.max(0, usage.tokensIn - usage.cacheHitInputTokens),
        costMicro:
          priceRow === null
            ? 0n
            : computeCostMicro({
                tokensIn: usage.tokensIn,
                tokensOut: usage.tokensOut,
                cacheHitInputTokens: usage.cacheHitInputTokens,
                rule: priceRuleFromRow(priceRow),
              }),
      });
    },
    onEvent: (event) => {
      const detail = { ...event.detail, scene: input.scene };
      if (event.level === 'error') input.logger.error(event.message, detail);
      else if (event.level === 'warn') input.logger.warn(event.message, detail);
      else input.logger.info(event.message, detail);
    },
  };
}

export function createAuthoringRuntime(options: AuthoringRuntimeOptions): AuthoringRuntime {
  const { config, logger, pool } = options;
  const store = options.store ?? (pool === null ? null : createAuthoringStore(pool));
  const repos: RepositorySet | null = pool === null ? null : createRepositories(pool, { dataDir: config.dataDir });
  const executor = pool === null ? null : createPoolExecutor(pool);
  /**
   * 嵌入提供方：显式注入（测试）> 假模型哈希嵌入（离线自测）> 按 `model_configs` 解析（真实部署）。
   * 每次调用现取，不缓存明文 Key；解析失败一律 `null` = 检索降级，不抛到路由层。
   */
  const resolveEmbedding = async (): Promise<EmbeddingProvider | null> => {
    if (options.embedding !== undefined) return options.embedding;
    if (config.fakeModel) return createHashEmbeddingProvider();
    const provider = await resolveEmbeddingProvider(repos, options.vault ?? null, {
      platformKeys: config.platformKeys,
      onWarn: (message) => logger.warn(message),
    });
    return provider;
  };

  /**
   * 嵌入配置本体（`baseUrl` / `modelName`）：档案抽取要靠它判断「主笔和嵌入是不是挤同一张本机显存」。
   * provider 只有 model，没有 baseUrl，所以这里单独取配置——不做第二套选择规则，走同一个 resolver。
   */
  const resolveEmbeddingConfig = async (): Promise<ModelConfigRecord | null> => {
    if (repos === null || options.embedding !== undefined) return null;
    const resolved = await resolveEmbeddingModel(repos, options.vault ?? null, {
      platformKeys: config.platformKeys,
    }).catch(() => null);
    return resolved?.config ?? null;
  };

  /** 生成/修订共用的参考书范围：显式 refIds > 参与融合；只允许本作品已挂载的书。 */
  const resolveRequestedRefIds = async (
    workId: string,
    requested: readonly string[] | undefined,
  ): Promise<readonly string[]> => {
    const store = requireStore();
    const refs = await store.listRefs(workId);
    const attached = new Set(refs.map((ref) => ref.id));
    const refIds =
      requested === undefined ? await store.listParticipatingRefIds(workId) : [...new Set(requested)];
    const invalid = refIds.find((refId) => !attached.has(refId));
    if (invalid !== undefined) throw validationError(`参考书 ${invalid} 不属于本作品`);
    return refIds;
  };

  /**
   * 批次 3.2：章纲模板走提示词版本库（作品模板 > 全局模板），库缺失或读取失败回落内置 v2。
   * 只影响「章纲生成」这一条路径，不动章正文的 L4。
   */
  const resolveOutlineTemplate = async (workId: string): Promise<string> => {
    if (pool === null) return L4_OUTLINE_TEMPLATE_V2;
    try {
      const { items } = await createPromptStore(pool).listTemplates(workId);
      const candidates = items.filter((item) => item.key === 'L4.outline');
      const chosen = candidates.find((item) => item.scope === 'work') ?? candidates.find((item) => item.scope === 'global');
      const content = chosen?.currentVersion?.content;
      return typeof content === 'string' && content.trim() !== '' ? content : L4_OUTLINE_TEMPLATE_V2;
    } catch {
      return L4_OUTLINE_TEMPLATE_V2;
    }
  };

  /**
   * 任务模板解析（库优先、内置常量兜底）。
   *
   * 一条 key 一个入口：续写/仿写各有 1–3 条模板，逐个写 resolver 会复制五份同样的
   * "取 work 域否则 global 域否则兜底" 的逻辑（前三个大纲 resolver 已经这样漂着了）。
   */
  const resolveTaskTemplate = async (
    workId: string,
    key: string,
    fallback: { readonly content: string; readonly versionId: string },
  ): Promise<{ readonly content: string; readonly versionId: string }> => {
    if (pool === null) return fallback;
    try {
      const { items } = await createPromptStore(pool).listTemplates(workId);
      const matched = items.filter((item) => item.key === key);
      const chosen =
        matched.find((item) => item.scope === 'work') ??
        matched.find((item) => item.scope === 'global');
      const content = chosen?.currentVersion?.content;
      if (typeof content !== 'string' || content.trim() === '') return fallback;
      return {
        content,
        versionId: chosen?.currentVersion?.id ?? fallback.versionId,
      };
    } catch {
      return fallback;
    }
  };

  /** 续写分析用的三条模板（梗概 / 线索 / 账本）。 */
  const resolveSequelTemplates = async (workId: string) => {
    const summary = await resolveTaskTemplate(workId, 'L4.sequel_summary', {
      content: L4_SEQUEL_SUMMARY_TEMPLATE_V1,
      versionId: 'builtin-l4-sequel-summary-v1',
    });
    const threads = await resolveTaskTemplate(workId, 'L4.sequel_threads', {
      content: L4_SEQUEL_THREADS_TEMPLATE_V1,
      versionId: 'builtin-l4-sequel-threads-v1',
    });
    const recap = await resolveTaskTemplate(workId, 'L4.sequel_recap', {
      content: L4_SEQUEL_RECAP_TEMPLATE_V1,
      versionId: 'builtin-l4-sequel-recap-v1',
    });
    return { summary, threads, recap };
  };

  const resolveOutlineCandidateTemplate = async (
    workId: string,
  ): Promise<{ content: string; versionId: string }> => {
    const fallback = {
      content: L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
      versionId: 'builtin-l4-outline-candidates-v1',
    };
    if (pool === null) return fallback;
    try {
      const { items } = await createPromptStore(pool).listTemplates(workId);
      const candidates = items.filter((item) => item.key === 'L4.outline_candidates');
      const chosen =
        candidates.find((item) => item.scope === 'work') ??
        candidates.find((item) => item.scope === 'global');
      const content = chosen?.currentVersion?.content;
      if (typeof content !== 'string' || content.trim() === '') return fallback;
      return {
        content,
        versionId: chosen?.currentVersion?.id ?? fallback.versionId,
      };
    } catch {
      return fallback;
    }
  };

  const resolveOutlineRefineTemplate = async (
    workId: string,
  ): Promise<{ content: string; versionId: string }> => {
    const fallback = {
      content: L4_OUTLINE_REFINE_TEMPLATE_V1,
      versionId: 'builtin-l4-outline-refine-v1',
    };
    if (pool === null) return fallback;
    try {
      const { items } = await createPromptStore(pool).listTemplates(workId);
      const candidates = items.filter((item) => item.key === 'L4.outline_refine');
      const chosen =
        candidates.find((item) => item.scope === 'work') ??
        candidates.find((item) => item.scope === 'global');
      const content = chosen?.currentVersion?.content;
      if (typeof content !== 'string' || content.trim() === '') return fallback;
      return {
        content,
        versionId: chosen?.currentVersion?.id ?? fallback.versionId,
      };
    } catch {
      return fallback;
    }
  };

  const resolveOutlineExpandTemplate = async (
    workId: string,
  ): Promise<{ content: string; versionId: string }> => {
    const fallback = {
      content: L4_OUTLINE_EXPAND_TEMPLATE_V1,
      versionId: 'builtin-l4-outline-expand-v1',
    };
    if (pool === null) return fallback;
    try {
      const { items } = await createPromptStore(pool).listTemplates(workId);
      const candidates = items.filter((item) => item.key === 'L4.outline_expand');
      const chosen =
        candidates.find((item) => item.scope === 'work') ??
        candidates.find((item) => item.scope === 'global');
      const content = chosen?.currentVersion?.content;
      if (typeof content !== 'string' || content.trim() === '') return fallback;
      return {
        content,
        versionId: chosen?.currentVersion?.id ?? fallback.versionId,
      };
    } catch {
      return fallback;
    }
  };

  /** 把参考书档案/片段与上级大纲压成候选模板变量；检索失败只降级为空片段。 */
  /**
   * 作品开关的最终判定（二期）：有作品设置行用它的 researchEnabled；
   * **没有设置行的作品回落全局默认** `app_settings.researchEnabledDefault`（默认 false）——
   * 语义是「默认值」而不是「强制开」：作者对单个作品关掉后永远以作品为准。
   */
  async function researchEnabledOf(workId: string): Promise<boolean> {
    const store = requireStore();
    const settings = await store.getWorkSettings(workId).catch(() => null);
    if (settings !== null) return settings.researchEnabled === true;
    const global = await store.getAppSettings().catch(() => ({}) as Record<string, unknown>);
    return global['researchEnabledDefault'] === true;
  }

  /**
   * 大纲链的查资料简报块（FR-24 / ADR-25）。
   *
   * 产出条件：作品开关 `research_enabled` 开 **且** 存在已采纳批——两者任一不满足都是空串，
   * 空串时大纲 system 逐字不变（设计 §0 硬边界 1：查资料是可选增强，永不作闸门）。
   * 任何一步失败都降级为空串并只记 warning，大纲链不连坐。
   */
  async function buildResearchBriefBlock(
    workId: string,
  ): Promise<{ readonly text: string; readonly truncated: boolean }> {
    const store = requireStore();
    if (!(await researchEnabledOf(workId).catch(() => false))) return { text: '', truncated: false };
    const batch = await store.getAdoptedResearchBatch(workId).catch(() => null);
    if (batch === null || batch.brief === null) return { text: '', truncated: false };
    const items = await store.listResearchItems(batch.id).catch(() => []);
    const block = capResearchBlock(
      renderResearchBrief(
        batch.brief,
        items.map((item) => ({ idx: item.idx, title: item.title, url: item.url })),
      ),
    );
    if (block.truncated) {
      logger.warn('查资料简报超出 token 上限，已截断注入', {
        workId,
        batchId: batch.id,
        tokens: block.tokens,
      });
    }
    return { text: block.text, truncated: block.truncated };
  }

  const buildOutlineCandidateContext = async (input: {
    readonly workId: string;
    readonly level: OutlineLevel;
    readonly prompt: string;
    readonly refIds: readonly string[];
    readonly parent: OutlineDetailRecord | null;
    /** 调用方已取过作品，传进来省一次查询；不传则这里自己读（读失败按新书处理）。 */
    readonly work?: WorkDetailRecord | null;
    /**
     * 显式章号区间（修订用）：修订的基线是「现有这份 L2 的 1–10 章」，
     * 不是「L1 规划的前 30 章」——不显式给就会把范围块写成 1–30，模型顺手扩写。
     */
    readonly chapterSpan?: { readonly startNo: number; readonly count: number };
  }): Promise<{
    readonly referenceDigest: string;
    readonly referenceExcerpts: string;
    readonly parentOutline: string;
    readonly chapterCount: number;
    readonly archiveIds: readonly string[];
    readonly passageRefIds: readonly string[];
    /** 续写硬约束块；非续写作品为空串（与改动前逐字一致）。 */
    readonly sequelBlock: string;
    /** 仿写方案块；没选过方案的空串（新书路径逐字不变）。 */
    readonly fusionBlock: string;
    /** 查资料简报块（FR-24）：开关 on 且有已采纳批时非空，否则空串（大纲链逐字不变）。 */
    readonly researchBrief: string;
    /** 本次输出的最小合法章号（= 已有正文最大章号 + 1）。 */
    readonly minChapterNo: number;
    /** 范围硬约束块：本批是全书哪一段、全书规划多少章（L2 不许提前收尾）。 */
    readonly rangeBlock: string;
    readonly totalChapters: number | null;
    readonly lengthTarget: number | null;
  }> => {
    const store = requireStore();
    const [refs, archives, manuscript, tail, fusionPlan] = await Promise.all([
      store.listRefs(input.workId),
      store.listLatestArchives(input.workId).catch(() => [] as const),
      store.getManuscriptSummary(input.workId).catch(() => null),
      store.getManuscriptTail(input.workId, 400).catch(() => null),
      store.getAdoptedFusionPlan(input.workId).catch(() => null),
    ]);
    const work =
      input.work ?? (await store.getWork(input.workId).catch(() => null));
    const chapterStartNo = manuscript === null ? 1 : manuscript.maxChapterNo + 1;
    /**
     * 续写约束块的另外两段：**已确认**的未回收线索 + 前情账本。
     *
     * 线索只取 confirmed 的：模型抽出来的草稿作者还没认，直接写进提示词
     * 等于让模型拿自己的猜测当既定事实去编后续情节——错一条就会一路带到正文。
     */
    const bible =
      chapterStartNo > 1
        ? await store.getLatestBible(input.workId).catch(() => null)
        : null;
    const openThreads =
      bible === null
        ? []
        : bible.foreshadows
            .filter((item) => item.confirmed && item.status === 'open')
            .map((item) =>
              item.setChapterNo === null
                ? item.label
                : `第${String(item.setChapterNo)}章埋：${item.label}`,
            );
    const sequelBlock = buildSequelBriefBlock(
      chapterStartNo <= 1
        ? null
        : {
            chapterStartNo,
            existingChapterCount: manuscript?.chapterCount ?? 0,
            sourceTitle: work?.sequelSource?.sourceTitle ?? null,
            recap: renderRecapFor(recapFromJson(work?.sequelRecap ?? null)),
            openThreads,
            lastChapterTail: tail,
          },
    );
    const titleById = new Map(refs.map((ref) => [ref.id, ref.title]));
    const selectedArchives = archives.filter(
      (archive) => archive.refId !== null && input.refIds.includes(archive.refId),
    );
    const digestInputs: OutlineReferenceArchive[] = selectedArchives.map((archive) => ({
      refTitle: titleById.get(archive.refId ?? '') ?? '参考书',
      plotSummary: archive.plotSummary,
      characters: archive.characters.map((item) => ({
        name: item.name,
        role: item.role,
        identity: item.identity,
      })),
      world: archive.world.map((item) => ({ name: item.name, rule: item.rule })),
      styleFeatures: Array.isArray(archive.style?.features)
        ? archive.style.features.filter((item): item is string => typeof item === 'string')
        : [],
    }));

    let excerpts: readonly { refTitle: string; content: string }[] = [];
    let passageRefIds: readonly string[] = [];
    if (pool !== null && input.refIds.length > 0) {
      const embedding = await resolveEmbedding().catch(() => null);
      const query = `${input.prompt}\n${input.parent === null ? '' : buildParentOutlineText(input.parent, 600)}`
        .trim()
        .slice(0, 400);
      const recall = await recallReferencePassages(
        { db: asSqlDb(pool), embedding },
        {
          refIds: input.refIds,
          workId: input.workId,
          query,
          limit: 6,
        },
      ).catch((error: unknown) => {
        logger.warn('大纲候选参考书检索降级', { err: errorMessageOf(error) });
        return null;
      });
      if (recall !== null) {
        excerpts = recall.passages.map((passage) => ({
          refTitle: titleById.get(passage.refId) ?? '参考书',
          content: passage.content,
        }));
        passageRefIds = recall.refIds;
      }
    }

    const lengthTarget = work?.targetLength ?? null;
    // 查资料简报（FR-24）：helper 内部全降级，开关 off / 无采纳批 / 失败一律空串
    const researchBrief = await buildResearchBriefBlock(input.workId);
    const candidateChapterCount = input.chapterSpan?.count ?? resolveCandidateChapterCount(input.level, input.parent);
    const rangeStartNo = input.chapterSpan?.startNo ?? chapterStartNo;
    const totalChapters = resolvePlannedChapterTotal({
      parent: input.parent,
      lengthTarget,
    });
    return {
      referenceDigest: buildReferenceDigest(digestInputs, OUTLINE_REFERENCE_DIGEST_MAX_CHARS),
      referenceExcerpts: buildReferenceExcerpts(excerpts, OUTLINE_REFERENCE_EXCERPTS_MAX_CHARS),
      parentOutline: buildParentOutlineText(input.parent),
      chapterCount: candidateChapterCount,
      archiveIds: selectedArchives.map((archive) => archive.id),
      passageRefIds,
      sequelBlock,
      fusionBlock: buildFusionPlanBlock(
        fusionPlan === null || input.refIds.length === 0
          ? null
          : fusionPlan.plans.find((item) => item.ordinal === fusionPlan.selectedOrdinal) ?? null,
      ),
      researchBrief: researchBrief.text,
      minChapterNo: rangeStartNo,
      // 「本批是全书哪一段」随上下文一起下发：模板可被作者改，这条不能丢
      rangeBlock: buildOutlineRangeBlock({
        level: input.level,
        startNo: rangeStartNo,
        count: candidateChapterCount,
        totalChapters,
        lengthTarget,
      }),
      totalChapters,
      lengthTarget,
    };
  };

  /**
   * 确认 L2 之后的级联后果（标脏/解绑/改绑 + 物化 + 状态推进）。
   *
   * 抽成内部函数是因为**两个入口**都要这套后果：作者点「确认章纲」，
   * 以及补缺时「微调相邻章纲 + 补章」造出的新版本（也要走同一条级联，否则
   * 章纲改了、章节绑定没跟上）。顺序有依赖：先级联再物化（见 confirmOutline 注释）。
   */
  async function confirmL2Effects(confirmed: OutlineRecord): Promise<{
    readonly cascade: OutlineCascadeResult;
    readonly materialized: MaterializeChaptersResult;
  }> {
    const store = requireStore();
    const cascade = await store.syncChaptersWithConfirmedOutline(confirmed.workId);
    const materialized = await store.materializeChaptersFromOutline(confirmed.id);
    await advanceWorkState(store, workStateErrors, confirmed.workId, 'outline_confirmed', { strict: false });
    return { cascade, materialized };
  }

  /** 章纲章节 → 衔接锚点（只在区间前后找最近的一章）。 */
  function anchorNear(
    chapters: readonly { readonly chapterNo: number; readonly title: string | null; readonly events: unknown; readonly hook: string | null }[],
    chapterNo: number,
    side: 'before' | 'after',
  ): OutlineAnchor | null {
    const hit =
      side === 'before'
        ? [...chapters].filter((item) => item.chapterNo < chapterNo).sort((a, b) => b.chapterNo - a.chapterNo)[0]
        : [...chapters].filter((item) => item.chapterNo > chapterNo).sort((a, b) => a.chapterNo - b.chapterNo)[0];
    return hit === undefined
      ? null
      : toAnchor({ chapterNo: hit.chapterNo, title: hit.title, events: hit.events, hook: hit.hook });
  }

  /**
   * 章纲补缺（2026-11-08）：把已确认 L2 的缺号区间按全书大纲补齐，完成后自动物化章节。
   *
   * 直接补进已确认 L2（只插缺失章号），不走候选-确认：缺号是数据缺口（模型漏写/
   * 中途取消/改纲裁剪），作者要的是「补齐后能继续写」。生成约束见 buildOutlineFillGapBlock。
   */
  async function fillOutlineGaps(workId: string, options?: { readonly adjustNeighbors?: boolean }): Promise<{
    readonly taskId: string;
    readonly ranges: readonly OutlineGapRange[];
    readonly totalChapters: number;
    readonly totalGapChapters: number;
    readonly neighborCandidates: readonly number[];
  }> {
    const store = requireStore();
    const repos = requireRepos();
    const work = await store.getWork(workId);
    if (work === null) throw notFoundError(`作品 ${workId} 不存在`);

    const l2 = await store.getLatestConfirmedOutline(workId, 'L2');
    if (l2 === null) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '章纲还没确认，无法补缺章纲', {
        nextAction: '确认 L2 章纲',
        actionUrl: `/works/${workId}/outline`,
      });
    }
    const [l2DetailRaw, l1Record] = await Promise.all([
      store.getOutline(l2.id),
      store.getLatestConfirmedOutline(workId, 'L1'),
    ]);
    if (l2DetailRaw === null) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '章纲详情读取失败，请稍后重试');
    }
    const l2Detail = l2DetailRaw;
    const l1 = l1Record === null ? null : await store.getOutline(l1Record.id);
    const existingNos = l2Detail.chapters.map((chapter) => chapter.chapterNo);
    const volumes = volumesOf(l1?.payload ?? null);
    const lengthTarget = work.targetLength ?? null;
    const plannedTotal = resolvePlannedChapterTotal({ parent: l1, lengthTarget });
    const endNo = Math.max(plannedTotal ?? 0, ...existingNos);
    const ranges = planOutlineGaps({ existingChapterNos: existingNos, endNo });
    const totalGapChapters = ranges.reduce((sum, range) => sum + range.count, 0);
    if (ranges.length === 0) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '章纲没有缺号，不需要补齐', {
        nextAction: '直接生成章节',
      });
    }
    if (totalGapChapters > FILL_GAP_TOTAL_MAX) {
      throw validationError(
        `章纲缺 ${String(totalGapChapters)} 章，超过一次补缺上限 ${String(FILL_GAP_TOTAL_MAX)} 章；` +
          '这个规模建议在「大纲」页重新生成章纲，而不是逐段补',
      );
    }

    /**
     * 相邻章微调（2026-11-08 作者裁决：前后各 1 章、默认开启、有正文的跳过）。
     * 只允许「章纲里存在 + 还没有正文」的相邻章：有正文的章改章纲会让正文与章纲对不上，
     * 还会被级联标脏——补缺场景没必要冒这个险。
     */
    const adjustNeighbors = options?.adjustNeighbors === true;
    const windowNos = adjustNeighbors ? neighborWindowNos(ranges, endNo) : [];
    let neighborCandidates: number[] = [];
    if (windowNos.length > 0) {
      const outlineNos = new Set(existingNos);
      const inOutline = windowNos.filter((no) => outlineNos.has(no));
      if (inOutline.length > 0) {
        const textedRows = await requireExecutor().query<{ chapter_no: number }>(
          `SELECT chapter_no FROM chapters
            WHERE work_id = $1 AND chapter_no = ANY($2::int[]) AND deleted_at IS NULL
              AND current_version_id IS NOT NULL`,
          [workId, inOutline],
        );
        const texted = new Set(textedRows.rows.map((row) => Number(row.chapter_no)));
        neighborCandidates = inOutline.filter((no) => !texted.has(no));
      }
    }

    const task = await repos.tasks.create({
      workId,
      type: 'outline_fill_gaps',
      totalUnits: ranges.length,
      payload: { l2Id: l2.id, ranges, endNo, neighborCandidates },
    });
    // 完成统计（executeTask 的回调必须是 void：结果留给变量，供日志与任务 payload 回写）
    const outcome = {
      inserted: 0,
      materializedChapters: 0,
      adjusted: [] as number[],
      rejectedNeighbors: [] as { chapterNo: number; reason: string }[],
    };
    track(
      executeTask(task.id, null, async () => {
        const resolved = await gatewayFor('outline');
        if (resolved === null) {
          throw new ApiError(409, 'E_KEY_MISSING', '未配置可用的对话模型，无法补章纲', {
            actionUrl: '/settings/models',
          });
        }
        const { gateway, sampling } = resolved;
        const template = await resolveOutlineTemplate(workId);
        const l0 = await store.getLatestConfirmedOutline(workId, 'L0');
        const l0Payload = (l0?.payload ?? {}) as Record<string, unknown>;
        const textOf = (key: string, fallback: string): string => {
          const value = l0Payload[key];
          return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
        };
        const theme = textOf('theme', '（未填写，按已有章纲推断）');
        const centralConflict = textOf('centralConflict', '（未填写，按已有章纲推断）');
        const ending = textOf('ending', '（未填写，保持开放）');
        const vars = { workTitle: work.title, level: 'L2' as OutlineLevel };
        const merged: OutlineChapterInput[] = [];
        const neighborPatches: NeighborPatch[] = [];
        // 查资料简报（FR-24）：补缺同属大纲链，作品级取一次、各区间共用
        const fillGapResearchBrief = (await buildResearchBriefBlock(workId)).text;

        for (const [index, range] of ranges.entries()) {
          const endRange = range.startNo + range.count - 1;
          const hooks = taskModelHooks({
            scene: 'outline_generate',
            workId,
            taskId: task.id,
            model: gateway.model,
            repos,
            logger,
          });
          // 取消在区间之间生效：正在生成的这一段会跑完（半个区间落库比丢掉更糟）。
          if (await hooks.isCancelled()) break;

          const picked = volumeForBatch(volumes, range.startNo, endRange);
          const context: OutlineContextParts = {
            referenceDigest: '',
            referenceExcerpts: '',
            parentOutline: l1 === null ? '' : buildParentOutlineText(l1),
            chapterCount: range.count,
            archiveIds: [],
            passageRefIds: [],
            sequelBlock: '',
            fusionBlock: '',
            researchBrief: fillGapResearchBrief,
            minChapterNo: range.startNo,
            rangeBlock: buildOutlineRangeBlock({
              level: 'L2',
              startNo: range.startNo,
              count: range.count,
              totalChapters: endNo,
              lengthTarget,
              volume: picked?.volume ?? null,
              crossesInto: picked?.crossesInto ?? null,
            }),
            totalChapters: endNo,
            lengthTarget,
          };
          const systemContent =
            renderOutlineSystem(template, { ...vars, chapterCount: range.count }, context) +
            '\n\n' +
            buildOutlineFillGapBlock({
              startNo: range.startNo,
              count: range.count,
              totalChapters: endNo,
              theme,
              centralConflict,
              ending,
              volume:
                picked?.volume === null || picked?.volume === undefined
                  ? null
                  : { no: picked.volume.no, title: picked.volume.title, coreEvent: picked.volume.coreEvent },
              before: anchorNear(l2Detail.chapters, range.startNo, 'before'),
              after: anchorNear(l2Detail.chapters, endRange, 'after'),
            }) +
            // 相邻章微调段（只给窗口内且无正文的章；没有可改的章就不出现这一段）
            (() => {
              if (!adjustNeighbors || neighborCandidates.length === 0) return '';
              const anchors = neighborCandidates
                .filter((no) => no >= range.startNo - 1 && no <= endRange + 1)
                .map((no) => {
                  const hit = l2Detail.chapters.find((chapter) => chapter.chapterNo === no);
                  return hit === undefined
                    ? null
                    : toAnchor({ chapterNo: hit.chapterNo, title: hit.title, events: hit.events, hook: hit.hook });
                })
                .filter((item): item is OutlineAnchor => item !== null);
              const block = buildNeighborPatchBlock({ neighbors: anchors, startNo: range.startNo, endNo: endRange });
              return block === '' ? '' : `\n\n${block}`;
            })();
          const intro =
            `请补齐第 ${String(range.startNo)}–${String(endRange)} 章的章纲（共 ${String(range.count)} 章），` +
            '严格衔接前后章（见前文给出的前后章纲），全部内容围绕全书大纲。只输出 JSON。';
          const generated = await generateOutline({
            gateway,
            sampling,
            level: 'L2',
            context,
            systemContent,
            maxTokensCeiling: 32_000,
            // 缺口必须补满：少写会被判无效重问（章号越界同理）
            minL2Chapters: range.count,
            maxChapterNo: endRange,
            ...hooks,
            userContentForAttempt: (attempt, lastFailure) =>
              attempt === 0
                ? intro
                : `${intro}上一次输出不合格（${lastFailure}）。请重新输出第 ${String(range.startNo)}–${String(
                    endRange,
                  )} 章：` +
                  levelShapeHint('L2') +
                  (missingFieldsHint(lastFailure) === ''
                    ? ''
                    : `上一次缺少的字段是 ${missingFieldsHint(lastFailure)}，这次必须逐个写出来；`) +
                  '章号必须严格落在本区间内，不要解释、不要 Markdown 围栏。',
          });
          // 模型偶尔顺手多写区间外的章：越界条目直接丢弃，不能落库污染章纲。
          const accepted = generated.chapters.filter(
            (chapter) => chapter.chapterNo >= range.startNo && chapter.chapterNo <= endRange,
          );
          const missingInRange = range.count - new Set(accepted.map((chapter) => chapter.chapterNo)).size;
          if (missingInRange > 0) {
            logger.warn('章纲补缺仍有缺号（本次只落已生成的章）', {
              range: `${String(range.startNo)}-${String(endRange)}`,
              missingInRange,
            });
          }
          merged.push(...accepted);
          // 相邻章微调：模型把修订放在 payload.neighbors（顶层字段会被解析器丢掉）。
          // 校验只认「窗口内且无正文」的章；不合格的整条丢弃，绝不阻断补缺。
          const neighborParsed = parseNeighborPatches({
            raw: (generated.payload as Record<string, unknown> | null)?.['neighbors'],
            allowedNos: neighborCandidates,
            existing: l2Detail.chapters.map((chapter) => ({
              chapterNo: chapter.chapterNo,
              title: chapter.title ?? `第${String(chapter.chapterNo)}章`,
              events: Array.isArray(chapter.events)
                ? chapter.events.filter((entry): entry is string => typeof entry === 'string')
                : [],
              hook: chapter.hook ?? '',
            })),
          });
          neighborPatches.push(...neighborParsed.patches);
          outcome.rejectedNeighbors.push(...neighborParsed.rejected);
          await requireExecutor()
            .query(
              `UPDATE tasks SET done_units = $2, current_unit = $3, heartbeat_at = now(), updated_at = now() WHERE id = $1`,
              [task.id, index + 1, `ch${String(range.startNo)}`],
            )
            .catch(() => undefined);
        }

        if (neighborPatches.length > 0) {
          // 有微调：造**新版本 L2** + 确认——旧版 superseded、级联自动改绑、自动物化，
          // 与作者手动改纲完全同一条链路，旧版本保留可回退。
          // 只改窗口内且无正文的章（启动时已过滤），所以级联不会把任何已写章节标脏。
          const patchByNo = new Map(neighborPatches.map((patch) => [patch.chapterNo, patch]));
          const chaptersForVersion: OutlineChapterInput[] = l2Detail.chapters
            .map((chapter): OutlineChapterInput => {
              const patch = patchByNo.get(chapter.chapterNo);
              return {
                chapterNo: chapter.chapterNo,
                title: patch?.title ?? chapter.title,
                events: patch?.events ?? chapter.events,
                characters: chapter.characters,
                infoGain: chapter.infoGain,
                hook: patch?.hook ?? chapter.hook,
                wordTarget: chapter.wordTarget,
                function: chapter.function,
              };
            })
            .concat(merged);
          const draft = await store.updateOutline(l2.id, { chapters: chaptersForVersion });
          const confirmed = await store.confirmOutline(draft.id);
          const effects = await confirmL2Effects(confirmed);
          outcome.inserted = merged.length;
          outcome.materializedChapters = effects.materialized.created.length;
          outcome.adjusted = neighborPatches.map((patch) => patch.chapterNo);
          logger.info('章纲补缺完成（含相邻章微调）', {
            workId,
            adjusted: outcome.adjusted,
            inserted: outcome.inserted,
            materializedChapters: outcome.materializedChapters,
          });
        } else {
          // 幂等落库：已存在的章号跳过，绝不覆盖作者已改过的章纲。
          const inserted = await store.appendOutlineChapters(l2.id, merged);
          const materialized =
            inserted > 0 ? await store.materializeChaptersFromOutline(l2.id).catch(() => null) : null;
          outcome.inserted = inserted;
          outcome.materializedChapters = materialized?.created.length ?? 0;
          logger.info('章纲补缺完成', {
            workId,
            ranges: ranges.length,
            inserted,
            materializedChapters: outcome.materializedChapters,
          });
        }
        // 任务 payload 回写：作者在任务详情里能看到微调了哪几章、哪些修订被拒。
        await requireExecutor()
          .query(`UPDATE tasks SET payload_json = $2::jsonb WHERE id = $1`, [
            task.id,
            JSON.stringify({
              l2Id: l2.id,
              ranges,
              endNo,
              neighborCandidates,
              adjusted: outcome.adjusted,
              rejectedNeighbors: outcome.rejectedNeighbors,
            }),
          ])
          .catch(() => undefined);
      }),
    );

    return { taskId: task.id, ranges, totalChapters: endNo, totalGapChapters, neighborCandidates };
  }

  const fakeTurnsByKind: Record<GatewayKind, string> = {
    clarify: JSON.stringify({
      questions: ['本作的核心冲突是什么？', '主角最害怕失去什么？', '你希望读者读完后记住什么？'],
    }),
    outline: JSON.stringify({
      payload: {
        genre: '悬疑',
        theme: '记忆与身份',
        centralConflict: '主角追查被篡改的记忆',
        ending: '主角选择保留残缺的真实',
        pov: '第三人称限知',
        pacing: '冷静克制，慢热',
        lengthTarget: '80 万字',
        mainCharacters: ['林晚', '周沉'],
        worldHook: '记忆可以被机构存档',
        sellingPoint: '档案员视角的悬疑',
      },
      chapters: [
        {
          chapterNo: 1,
          title: '雨停之后',
          events: ['林晚收到一份匿名档案'],
          hook: '档案上是她自己的名字',
          infoGain: '林晚发现自己十年前已被登记为死亡',
          function: '爆发',
          wordTarget: 4000,
        },
      ],
    }),
    archive: JSON.stringify({
      plotSummary: '一名档案员追查被机构篡改的记忆。',
      characters: [{ name: '林晚', role: '主角', identity: '档案员', firstChapterNo: 1 }],
      relations: [{ fromName: '林晚', relation: '追查', toName: '周沉' }],
      world: [{ name: '记忆档案馆', rule: '记忆可以实体化存档' }],
      style: null,
    }),
    // 派生与蒸馏两步共用一份假输出：queries 供派生解析，topics 供蒸馏解析（sourceIdx[0] 对假搜索的首条命中恒有效）
    research: JSON.stringify({
      queries: ['城市下水道 维护 制度', '记忆档案 管理 办法'],
      topics: [
        {
          topic: '现实层参考',
          facts: [{ fact: '城市下水道通常由市政部门定期维护。', sourceIdx: [0], contested: false }],
        },
      ],
    }),
  };

  /**
   * 解析模型并**连同采样旋钮一起返回**：采样取自该任务路由的 `params_json`
   * （`think` 缺省 `off`，因为网关只读正文增量，见 `resolveChatSampling`）。
   * 每个调用点自己去查路由会漏（大纲候选就是漏了这份，三份候选全部拿到空正文）。
   */
  async function gatewayFor(
    kind: GatewayKind,
  ): Promise<{ readonly gateway: ChatGateway; readonly sampling: ChatSampling; readonly baseUrl: string | null } | null> {
    const taskType = kind === 'archive' ? 'summary' : kind === 'research' ? 'research' : 'outline';
    const samplingFor = async (): Promise<ChatSampling> => {
      if (repos === null) return resolveChatSampling(null);
      const params = await repos.modelRoutes
        .get(taskType)
        .then((route) => (route?.params ?? null) as Record<string, unknown> | null)
        .catch(() => null);
      return resolveChatSampling(params);
    };
    if (options.gatewayFactory !== undefined) {
      const injected = await options.gatewayFactory(kind);
      return injected === null
        ? null
        : { gateway: injected, sampling: await samplingFor(), baseUrl: null };
    }
    if (config.fakeModel) {
      return {
        gateway: createFakeGateway([{ text: fakeTurnsByKind[kind], tokensIn: 40, tokensOut: 80 }]),
        sampling: await samplingFor(),
        baseUrl: null,
      };
    }
    if (repos === null) return null;
    // 任务路由（S2-API-02）：档案抽取走 summary、大纲/澄清走 outline；平台模式无需用户 Key。
    const resolved = await resolveChatModel(repos, options.vault ?? null, {
      taskType,
      platformKeys: config.platformKeys,
    });
    if (resolved === undefined || resolved === null) return null;
    // `baseUrl` 只用来判「主笔跑在本机」——档案抽取要靠它决定要不要让嵌入让位。
    return {
      gateway: resolved.gateway,
      sampling: await samplingFor(),
      baseUrl: resolved.config.baseUrl ?? null,
    };
  }

  function requireVault(): KeyVault {
    if (options.vault === undefined) {
      throw new ApiError(503, 'E_VAULT_UNAVAILABLE', 'KeyVault 未初始化：无法读写模型 Key');
    }
    return options.vault;
  }

  // ── 大纲查资料（FR-24 / ADR-25）装配助手 ──────────────────────────────

  /** 当前选择的搜索提供商（app_settings.researchProvider；非法/缺省回落默认 Bing）。 */
  async function selectedResearchProvider(): Promise<ResearchProvider> {
    const stored = await requireStore().getAppSettings();
    const raw = typeof stored.researchProvider === 'string' ? stored.researchProvider : '';
    return (RESEARCH_PROVIDERS as readonly string[]).includes(raw)
      ? (raw as ResearchProvider)
      : RESEARCH_DEFAULT_PROVIDER;
  }

  /**
   * 提供商 + Key（EX-28）：无 Key 两档开箱即用；tavily 必须已存 Key，否则点名拒绝、不假跑。
   * Key 走 KeyVault（键 `research:<provider>`，ADR-13 同模型 Key 纪律），表里只留 last4。
   */
  async function resolveResearchConfig(): Promise<{ provider: ResearchProvider; apiKey: string }> {
    const provider = await selectedResearchProvider();
    if (!RESEARCH_PROVIDER_REQUIRES_KEY[provider]) return { provider, apiKey: '' };
    const apiKey = (await requireVault().get(`research:${provider}`)) ?? '';
    if (apiKey.trim() === '') {
      throw new ApiError(
        409,
        'E_RESEARCH_UNCONFIGURED',
        `查资料提供商「${RESEARCH_PROVIDER_LABELS[provider]}」尚未配置 Key，请先在设置页配置`,
        { actionUrl: '/settings/research' },
      );
    }
    return { provider, apiKey };
  }

  /** 搜索适配器：显式注入（测试）> 假模型确定性适配器 > 真实 HTTP 适配器。 */
  function makeResearchSearcher(provider: ResearchProvider, apiKey: string): ResearchSearcher {
    if (options.researchSearcherFactory !== undefined) {
      return options.researchSearcherFactory(provider, { apiKey, timeoutMs: RESEARCH_QUERY_TIMEOUT_MS });
    }
    if (config.fakeModel) return createFakeResearchSearcher(provider);
    return createResearchSearcher(provider, { apiKey, timeoutMs: RESEARCH_QUERY_TIMEOUT_MS });
  }

  /** 派生查询的实体输入：圣经里「像标签的名字」（沿用 rule-context 口径，长句一律跳过）。 */
  async function researchEntityNames(workId: string): Promise<string[]> {
    const bible = await requireStore().getLatestBible(workId).catch(() => null);
    if (bible === null) return [];
    const raw = [
      ...bible.characters.map((row) => row.name),
      ...bible.world.map((row) => row.name),
      ...bible.timeline.map((row) => row.label),
      ...bible.foreshadows.map((row) => row.label),
    ];
    const names: string[] = [];
    for (const value of raw) {
      const keyword = extractKeyword(value);
      if (keyword !== null && !names.includes(keyword)) names.push(keyword);
    }
    return names;
  }

  /** 查资料进度：逐查询推进 done_units（任务中心显示 N/M 条查询）。 */
  async function setResearchProgress(taskId: string, total: number, done: number, unit: string | null): Promise<void> {
    await requireExecutor()
      .query(
        `UPDATE tasks SET total_units = $2, done_units = $3, current_unit = $4,
                heartbeat_at = now(), updated_at = now()
          WHERE id = $1`,
        [taskId, total, done, unit],
      )
      .catch(() => undefined);
  }

  function modelBrief(record: {
    id: string;
    provider: string;
    modelName: string;
    mode: string;
    status: string;
  }): Record<string, unknown> {
    return {
      id: record.id,
      provider: record.provider,
      modelName: record.modelName,
      mode: record.mode,
      status: record.status,
    };
  }

  /** 微元入参：接受数字或十进制字符串，必须是 0–1e15 的整数。 */
  function parseMicroAmount(value: unknown, field: string): bigint {
    if (value === undefined || value === null || value === '') {
      throw validationError(`${field} 必传`);
    }
    const text = typeof value === 'number' ? String(Math.trunc(value)) : String(value).trim();
    if (!/^\d{1,15}$/u.test(text)) throw validationError(`${field} 必须是非负整数（微元）`);
    return BigInt(text);
  }

  /** 价格窗口校验（days 0=周日；start>end 表示跨零点）。 */
  function parsePriceWindows(
    value: unknown,
  ): readonly { days?: readonly number[]; start: string; end: string; multiplier: number }[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw validationError('windows 必须是数组');
    return value.map((item, index) => {
      if (typeof item !== 'object' || item === null) {
        throw validationError(`windows[${String(index)}] 必须是对象`);
      }
      const window = item as Record<string, unknown>;
      const start = String(window.start ?? '');
      const end = String(window.end ?? '');
      const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/u;
      if (!clock.test(start) || !clock.test(end)) {
        throw validationError(`windows[${String(index)}] 的 start/end 必须是 HH:mm`);
      }
      const multiplier = Number(window.multiplier);
      if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 100) {
        throw validationError(`windows[${String(index)}] 的 multiplier 必须在 (0, 100]`);
      }
      const daysRaw = window.days;
      if (daysRaw !== undefined) {
        if (!Array.isArray(daysRaw) || daysRaw.some((day) => !Number.isInteger(day) || Number(day) < 0 || Number(day) > 6)) {
          throw validationError(`windows[${String(index)}] 的 days 必须是 0–6 的整数数组`);
        }
      }
      return {
        ...(daysRaw === undefined ? {} : { days: (daysRaw as number[]).map((day) => Number(day)) }),
        start,
        end,
        multiplier,
      };
    });
  }

  function modelView(record: {
    id: string;
    mode: string;
    provider: string;
    kind: string;
    modelName: string;
    baseUrl: string | null;
    keyLast4: string | null;
    capabilities: Record<string, unknown> | null;
    status: string;
    priority: number;
  }): Record<string, unknown> {
    return {
      id: record.id,
      mode: record.mode,
      provider: record.provider,
      kind: record.kind,
      modelName: record.modelName,
      baseUrl: record.baseUrl,
      keyLast4: record.keyLast4,
      hasKey: record.keyLast4 !== null,
      capabilities: record.capabilities,
      status: record.status,
      priority: record.priority,
    };
  }

  /** file-id 能力冒烟：上传 ≥1 万字 txt → 引用（返回 id）→ 删除；失败只降能力位。 */
  async function smokeFileReference(
    record: { baseUrl: string | null; modelName: string },
    key: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (record.baseUrl === null) return { ok: false, error: '缺少 baseUrl' };
    const base = record.baseUrl.replace(/\/+$/u, '');
    const sample = '记忆档案馆的档案记录。'.repeat(1_200);
    try {
      const form = new FormData();
      form.append('purpose', 'assistants');
      form.append('file', new Blob([sample], { type: 'text/plain' }), 'memory-smoke.txt');
      const uploaded = await fetch(`${base}/files`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: form,
      });
      if (!uploaded.ok) return { ok: false, error: `上传失败 HTTP ${String(uploaded.status)}` };
      const payload = (await uploaded.json()) as { id?: unknown };
      if (typeof payload.id !== 'string') return { ok: false, error: '上传响应缺少 file id' };
      await fetch(`${base}/files/${payload.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${key}` },
      }).catch(() => undefined);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function requireStore(): AuthoringStore {
    if (store === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：写操作暂不可用（EX-22）', {
        cause: 'connect_failed',
      }, 2);
    }
    return store;
  }

  function requireRepos(): RepositorySet {
    if (repos === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：写操作暂不可用（EX-22）', {
        cause: 'connect_failed',
      }, 2);
    }
    return repos;
  }

  function requireExecutor(): NonNullable<typeof executor> {
    if (executor === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：写操作暂不可用（EX-22）', {
        cause: 'connect_failed',
      }, 2);
    }
    return executor;
  }

  /**
   * ux_active_task 只允许一个 queued/running/paused 任务（同作品同类型）。
   * 重新解析/重试时先取消上一个 paused 任务；running 时明确拒绝，避免两个执行者写同一资源。
   */
  async function prepareTask(workId: string, type: string): Promise<void> {
    const active = await requireExecutor().query<{ id: string; status: string }>(
      `SELECT id, status FROM tasks
        WHERE work_id = $1 AND type = $2 AND status IN ('queued', 'running', 'paused')`,
      [workId, type],
    );
    if (active.rows.some((row) => row.status === 'running')) {
      throw new ApiError(409, 'E_ACTIVE_TASK_EXISTS', `已有进行中的 ${type} 任务，请等待完成或先暂停`);
    }
    if (active.rows.length > 0) {
      await requireExecutor().query(
        `UPDATE tasks SET status = 'cancelled', pause_requested = false,
                finished_at = now(), updated_at = now()
          WHERE work_id = $1 AND type = $2 AND status IN ('queued', 'paused')`,
        [workId, type],
      );
    }
  }

  /** 在跑任务的心跳（20s 一次）：运行期对账靠它区分「长任务还活着」与「进程崩了」。 */
  const heartbeat = createTaskHeartbeat({
    beat: async (taskId) => {
      const repos = requireRepos();
      await repos.tasks.heartbeat(taskId);
    },
    onError: (error, taskId) => logger.warn('任务心跳失败（下一拍重试）', { taskId, err: errorMessageOf(error) }),
  });

  /**
   * 资源调度器：本机主笔同一刻只放一条任务进模型，云端模型不排队。
   * `yieldEmbedding` 是「把嵌入让出显存」的唯一入口——此前只有档案抽取在本地写死一次调用，
   * 现在谁需要让位都走这里，不再各写各的。
   */
  // S-02：进程级共享调度器（与章节运行时同一实例），这里只注册让位实现。
  setEmbeddingParkProvider(async () => {
    const embeddingConfig = await resolveEmbeddingModel(requireRepos(), options.vault ?? null, {
      platformKeys: config.platformKeys,
    }).catch(() => null);
    if (embeddingConfig === null) return { parked: false, note: '未配置嵌入模型，无需让位' };
    return parkOllamaEmbedding({
      embeddingBaseUrl: embeddingConfig.config.baseUrl,
      model: embeddingConfig.config.modelName ?? '',
    });
  });
  /**
   * S-02：把「本机端点每次调用排队」接到网关层（实现见 resource-scheduler）。
   * 只有回环地址才真排队；云端模型直接放行（没有本机显存争抢）。
   * 租约 hold 期 = 一次 streamChat，流中断/异常都在网关的 finally 里释放。
   * 章节运行时也装同一个钩子（幂等），所以两个运行时用的是**同一张** FIFO 队列。
   */
  installLocalWriterLeaseHook();

  /** 主笔路由是否指向本机：只有本机才需要为本机显存排队。 */
  async function isLocalWriterModel(): Promise<boolean> {
    const resolved = await resolveChatModel(requireRepos(), options.vault ?? null, {
      taskType: 'writer',
      platformKeys: config.platformKeys,
    }).catch(() => null);
    return resolved !== null && isLocalChatBaseUrl(resolved.config.baseUrl);
  }

  /** 单执行器：启动 → 心跳 → 资源租约 → 执行 → 落定（失败口径由调用方注入）。 */
  const taskExecutor = createTaskExecutor({
    tasks: {
      getById: async (id) => {
        const task = await requireRepos().tasks.getById(id).catch(() => null);
        return task === null ? null : { status: task.status, type: task.type };
      },
      start: async (id, claim) => requireRepos().tasks.start(id, claim),
      release: async (id) => requireRepos().tasks.release(id),
      complete: async (id) => requireRepos().tasks.complete(id),
      pause: async (id, input) => requireRepos().tasks.pause(id, input),
    },
    heartbeat,
    isLocalWriterModel,
    logger,
  });

  const jobs = new Set<Promise<void>>();
  function track(job: Promise<void>): void {
    const guarded = job.catch((error: unknown) => {
      logger.error('后台任务异常', { err: errorMessageOf(error) });
    });
    jobs.add(guarded);
    void guarded.finally(() => jobs.delete(guarded));
  }

  /**
   * 存量书的画像后台补齐（0052）：推荐/状态接口发现 ready 书没画像时触发一次。
   * 单飞行位（同时只有一个补齐循环在跑）；失败只留 warn，下次触发再试——
   * 画像只影响推荐质量，绝不反过来打断用户手上的动作。
   */
  let refProfileBackfillRunning = false;
  function kickRefProfileBackfill(reason: string): void {
    if (refProfileBackfillRunning || pool === null) return;
    const storeRef = store;
    if (storeRef === null) return;
    refProfileBackfillRunning = true;
    track(
      (async () => {
        try {
          const provider = await resolveEmbedding();
          if (provider === null) return;
          const startedAt = Date.now();
          const result = await backfillRefProfiles({ store: storeRef, provider, limit: 200 });
          logger.info('参考书画像补齐完成', { reason, ...result, ms: Date.now() - startedAt });
        } catch (error) {
          logger.warn('参考书画像补齐失败（下次推荐时再试）', { reason, err: errorMessageOf(error) });
        } finally {
          refProfileBackfillRunning = false;
        }
      })(),
    );
  }

  async function failTask(taskId: string, unitKey: string | null, error: unknown): Promise<void> {
    const code = errorCodeOf(error);
    const message = errorMessageOf(error);
    if (unitKey !== null) {
      await requireExecutor()
        .query(
          `UPDATE task_steps SET status = 'failed', checkpoint_json = $3::jsonb,
                  finished_at = now(), updated_at = now()
            WHERE task_id = $1 AND unit_key = $2`,
          [
            taskId,
            unitKey,
            JSON.stringify({ errorCode: code, message, resumeFrom: unitKey }),
          ],
        )
        .catch(() => undefined);
    }
    await requireRepos()
      .tasks.pause(taskId, {
        errorCode: code,
        errorMessageJson: {
          inputSummary: `任务 ${taskId} · 单元 ${unitKey ?? '(单步任务)'}`,
          actionsTaken: '当前单元未提交，前序数据保留',
          failureReason: `${code}: ${message}`,
          resumeFrom: unitKey ?? '重新发起任务',
          attempt: 1,
          errorCode: code,
        },
      })
      .catch(() => undefined);
  }

  /**
   * 单步任务（解析/档案抽取/大纲生成）**不写 task_steps**：
   * 该表的 done 约束要求 result_version_id（= chapter_versions.id），
   * 这些任务没有章节版本；强行造版本会污染章节表。章级任务仍由 TaskRunner 写 step。
   */
  async function executeTask(
    taskId: string,
    unitKey: string | null,
    run: () => Promise<void>,
  ): Promise<void> {
    const tasks = requireRepos().tasks;
    /**
     * 生命周期统一走单执行器（启动/心跳/资源租约/落定）。
     * 这里只保留两件与本函数绑定的业务：单步任务的 step 记账、失败落库口径（EX-12 四要素）。
     */
    await taskExecutor.run({
      taskId,
      scene: unitKey === null ? '后台任务' : `后台任务·${unitKey}`,
      onFailure: async (error) => failTask(taskId, unitKey, error),
      run: async () => {
        if (unitKey !== null) {
          if ((await tasks.getStep(taskId, unitKey)) === null) {
            await tasks.addStep({ taskId, unitKey });
          }
          await tasks.startStep(taskId, unitKey);
        }
        await run();
        if (unitKey !== null) {
          await requireExecutor().query(
            `UPDATE task_steps SET status = 'done', finished_at = now(), updated_at = now()
              WHERE task_id = $1 AND unit_key = $2`,
            [taskId, unitKey],
          );
        }
      },
    });
  }

  /** FR-17/EX-21：首次把原文发送给模型前必须确认出域（默认 false）。 */
  async function requireExfiltrationAck(): Promise<void> {
    const stored = await requireStore().getAppSettings();
    if (stored.exfiltrationAck !== true) {
      throw new ApiError(
        409,
        'E_EXFIL_UNACKED',
        '尚未确认「原文将发送至模型服务商」，请先在设置-数据页确认出域范围',
        { actionUrl: '/settings/data' },
      );
    }
  }

  function workSummary(work: {
    wordCount: number;
    chapterCount: number;
    targetLength: number | null;
  }): Record<string, unknown> {
    const percent =
      work.targetLength === null || work.targetLength <= 0
        ? null
        : Math.min(100, Math.round((work.wordCount / work.targetLength) * 1000) / 10);
    return {
      wordCount: work.wordCount,
      chapterCount: work.chapterCount,
      targetLength: work.targetLength,
      percent,
    };
  }

  const runtime: AuthoringRuntime = {
    store,

    async listWorks(input) {
      return requireStore().listWorks(input);
    },

    async createWork(input) {
      const title = input.title.trim();
      if (title === '') throw validationError('title 不能为空');
      const created = await requireStore().createWork({
        title,
        ...(input.genre === undefined ? {} : { genre: input.genre }),
        ...(input.targetLength === undefined ? {} : { targetLength: input.targetLength }),
      });
      return {
        work: { ...created.work, progress: workSummary(created.work) },
        settings: created.settings,
      };
    },

    async getWork(id) {
      const store = requireStore();
      const work = await store.getWork(id);
      if (work === null) throw notFoundError(`作品 ${id} 不存在`);
      const settings = await store.getWorkSettings(id);
      return { ...work, settings, progress: workSummary(work) };
    },

    async updateWork(id, rowVersion, patch) {
      if (!Number.isInteger(rowVersion) || rowVersion < 0) {
        throw validationError('row_version 必传且必须是非负整数');
      }
      const allowed = new Set(['title', 'genre', 'targetLength', 'pov']);
      if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
        throw validationError('作品状态不能直接改，请用归档 / 标记完成 / 重新打开 / 确认档案 / 确认章纲这些动作');
      }
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(patch)) {
        if (!allowed.has(key)) throw validationError(`不支持的字段：${key}`);
        clean[key] = value;
      }
      if (clean.title !== undefined && (typeof clean.title !== 'string' || clean.title.trim() === '')) {
        throw validationError('title 必须是非空字符串');
      }
      return requireStore().updateWork(id, rowVersion, clean as never);
    },

    async archiveWork(id, archived) {
      const store = requireStore();
      // 归档/恢复改走作品状态机：「有活跃任务不许归档」这条守卫此前形同虚设
      // （setWorkArchived 直写 archived/draft，绕过了 core-domain 的守卫）。
      await advanceWorkState(store, workStateErrors, id, archived ? 'archive' : 'restore', { strict: true });
      const work = await store.getWork(id);
      if (work === null) throw notFoundError(`作品 ${id} 不存在`);
      return work;
    },

    async completeWork(id) {
      const store = requireStore();
      await advanceWorkState(store, workStateErrors, id, 'mark_completed', { strict: true });
      const work = await store.getWork(id);
      if (work === null) throw notFoundError(`作品 ${id} 不存在`);
      return work;
    },

    async reopenWork(id) {
      const store = requireStore();
      await advanceWorkState(store, workStateErrors, id, 'reopen', { strict: true });
      const work = await store.getWork(id);
      if (work === null) throw notFoundError(`作品 ${id} 不存在`);
      return work;
    },

    async confirmArchive(archiveId, confirmed) {
      const store = requireStore();
      const archive = await store.setArchiveStatus(archiveId, confirmed ? 'confirmed' : 'draft');
      if (archive === null) throw notFoundError(`档案 ${archiveId} 不存在`);
      // 确认档案是「draft → planning」这一步的唯一扳机；撤回不再倒推状态，
      // 因为作品可能已经走到 planning 之后，硬退会把用户的章纲也一起判成不该存在。
      const transitioned = confirmed
        ? await advanceWorkState(store, workStateErrors, archive.workId, 'archive_confirmed', { strict: false })
        : null;
      return { archive, workStatusTransitioned: transitioned !== null };
    },

    async deleteWork(id, confirm, rowVersion) {
      if (confirm !== '删除') throw validationError('删除作品需要 body.confirm = "删除"');
      if (!Number.isInteger(rowVersion) || rowVersion < 0) {
        throw validationError('row_version 必传且必须是非负整数');
      }
      const store = requireStore();
      const work = await store.getWork(id);
      if (work === null) throw notFoundError(`作品 ${id} 不存在`);
      // 真删除：works 行与关联数据一并物理清除、不可恢复。UI 已在删除前明确二次确认。
      // 参考书属于库级共享资产，只随作品删掉 work_refs 挂载关系——删书是 DELETE /refs 的语义。
      // 删除事务返回快照（远端文件登记 + 记忆官型号），供钩子在行消失后仍能清理远端文件。
      const snapshot = await store.deleteWork(id, rowVersion);
      if (options.onWorkDeleted !== undefined) {
        await options.onWorkDeleted(id, snapshot).catch((error: unknown) => {
          logger.warn('删除作品后的外部资源清理失败（已登记待重试）', {
            workId: id,
            err: errorMessageOf(error),
          });
        });
      }
      return { deleted: true };
    },

    async getWorkSettings(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const settings = await store.getWorkSettings(workId);
      if (settings === null) throw notFoundError(`作品 ${workId} 尚无设置`);
      return settings;
    },

    async updateWorkSettings(workId, patch) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const clean: Record<string, unknown> = {};
      if (patch.refCount !== undefined) clean.refCount = validateRefCount(patch.refCount);
      if (patch.imitationStrength !== undefined) {
        if (!['light', 'medium', 'heavy'].includes(String(patch.imitationStrength))) {
          throw validationError('imitationStrength 必须是 light/medium/heavy');
        }
        clean.imitationStrength = patch.imitationStrength;
      }
      if (patch.autonomyMode !== undefined) {
        if (!['step', 'auto_after_outline', 'checkpoint'].includes(String(patch.autonomyMode))) {
          throw validationError('autonomyMode 必须是 step/auto_after_outline/checkpoint');
        }
        clean.autonomyMode = patch.autonomyMode;
      }
      if (patch.autoRevise !== undefined) {
        if (typeof patch.autoRevise !== 'boolean') throw validationError('autoRevise 必须是布尔值');
        clean.autoRevise = patch.autoRevise;
      }
      if (patch.researchEnabled !== undefined) {
        if (typeof patch.researchEnabled !== 'boolean') throw validationError('researchEnabled 必须是布尔值');
        clean.researchEnabled = patch.researchEnabled;
      }
      if (patch.embeddingMode !== undefined) {
        if (!['local', 'remote'].includes(String(patch.embeddingMode))) {
          throw validationError('embeddingMode 必须是 local/remote');
        }
        clean.embeddingMode = patch.embeddingMode;
      }
      if (patch.stylePreset !== undefined) {
        // 风格预设：null = 清掉；非 null 必须是 prompt-kit 里已定义的预设 id。
        if (patch.stylePreset !== null && stylePresetById(String(patch.stylePreset)) === null) {
          throw validationError(
            `stylePreset 必须是已知预设 id（${STYLE_PRESETS.map((preset) => preset.id).join('/')}）或 null`,
          );
        }
        clean.stylePreset = patch.stylePreset;
      }
      if (patch.beatMode !== undefined) {
        // C1 两段式生成档位：refined 会多一次轻量调用，取值必须显式白名单。
        if (!['direct', 'refined'].includes(String(patch.beatMode))) {
          throw validationError('beatMode 必须是 direct/refined');
        }
        clean.beatMode = patch.beatMode;
      }
      if (patch.experiments !== undefined) {
        // S-12：键与取值都必须在白名单内（未登记 → 400，并列出可用键）。
        // 整体替换而不是合并：关一个开关不必先读一遍再回写。
        clean.experiments = parseExperiments(patch.experiments).value;
      }
      if (Object.keys(clean).length === 0) throw validationError('没有可更新的设置字段');
      const settings = await store.updateWorkSettings(workId, clean as never);
      return { settings, effectiveFrom: '后续章节' };
    },

    async listRefs(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const items = await store.listRefs(workId);
      const settings = await store.getWorkSettings(workId).catch(() => null);
      return {
        items: items.map((item) => ({
          id: item.id,
          title: item.title,
          format: item.format,
          sizeBytes: item.sizeBytes,
          wordCount: item.wordCount,
          chapterCount: item.chapterCount,
          // 非正文章数（上架感言/书籍信息）：UI 用它解释「为什么 80 章只召回 78 章」
          excludedChapters: item.excludedChapters,
          status: item.status,
          errorCode: item.errorCode,
          createdAt: item.createdAt,
          participate: item.participate,
        })),
        count: items.length,
        limit: MAX_REFS_PER_WORK,
        // 「参与中 / 数量上限」分开给：UI 才能解释为什么第 N 本开不了
        participating: items.filter((item) => item.participate && item.status === 'ready').length,
        refCount: settings?.refCount ?? MAX_REFS_PER_WORK,
      };
    },

    async listRefLibrary(workId, input = {}) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const page = await store.listLibraryRefs(workId, {
        ...(input.q === undefined ? {} : { q: input.q }),
        limit: input.limit ?? 30,
        offset: input.offset ?? 0,
      });
      const items = await store.listRefs(workId);
      const settings = await store.getWorkSettings(workId).catch(() => null);
      return {
        items: page.items.map((item) => ({
          id: item.id,
          title: item.title,
          format: item.format,
          sizeBytes: item.sizeBytes,
          wordCount: item.wordCount,
          chapterCount: item.chapterCount,
          excludedChapters: item.excludedChapters,
          status: item.status,
          errorCode: item.errorCode,
          createdAt: item.createdAt,
          attached: item.attached,
          participate: item.attached ? items.some((row) => row.id === item.id && row.participate) : false,
          workCount: item.workCount,
        })),
        total: page.total,
        // 已挂载 / 硬上限 / 参与上限：UI 要能解释「为什么挂不上」和「为什么开了不参与」
        attached: items.length,
        limit: MAX_REFS_PER_WORK,
        refCount: settings?.refCount ?? MAX_REFS_PER_WORK,
        participating: items.filter((item) => item.participate && item.status === 'ready').length,
      };
    },

    async listRefPool(input = {}) {
      const store = requireStore();
      const page = await store.listPoolRefs({
        ...(input.q === undefined ? {} : { q: input.q }),
        limit: input.limit ?? 30,
        offset: input.offset ?? 0,
      });
      return {
        items: page.items.map((item) => ({
          id: item.id,
          title: item.title,
          format: item.format,
          sizeBytes: item.sizeBytes,
          wordCount: item.wordCount,
          chapterCount: item.chapterCount,
          excludedChapters: item.excludedChapters,
          status: item.status,
          errorCode: item.errorCode,
          createdAt: item.createdAt,
          workCount: item.workCount,
          vectorChunks: item.vectorChunks,
          workIds: item.workIds,
          // 书确实存在本项目数据目录里，界面把文件名与完整路径给出来才算「找得到」
          fileName: basename(item.filePath),
          filePath: item.filePath,
        })),
        total: page.total,
        limit: MAX_REFS_PER_WORK,
      };
    },

    async tidyRefFiles(input = {}) {
      const store = requireStore();
      return tidyRefFiles(store, { ...(input.apply === undefined ? {} : { apply: input.apply }) });
    },

    /**
     * 参考书推荐（新建向导第 2 步）：查询文本嵌一次 + 书籍画像精确扫描一次。
     * 档位按排名定（1–3 优先看 / 4–7 相关 / 8+ 可参考），不把余弦分数当百分比上屏。
     */
    async recommendRefs(workId, input) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const query = input.query.trim();
      if (query === '') throw validationError('创作想法不能为空');

      const attachedCount = await store.countRefs(workId);
      const remainingSlots = Math.max(0, MAX_REFS_PER_WORK - attachedCount);
      const provider = await resolveEmbedding();
      const modelId = provider?.modelId ?? null;
      const counts = await store.getRefProfileCounts(modelId);
      const progress = {
        profiled: counts.profiledRefs,
        profileable: counts.missingRefs,
        profiling: counts.parsingRefs,
      };
      const notAvailable = (reason: string, degraded: boolean): Record<string, unknown> => ({
        items: [],
        remainingSlots,
        limit: MAX_REFS_PER_WORK,
        ...progress,
        degraded,
        reason,
      });
      if (remainingSlots === 0) return notAvailable('work_full', false);
      if (provider === null) return notAvailable('no_embedding', true);
      if (provider.dim !== VECTOR_COLUMN_DIM) {
        logger.warn('嵌入维度与库内列不符，推荐降级', { dim: provider.dim });
        return notAvailable('no_embedding', true);
      }

      // 题材放在想法前面：类型词是强信号，不与长句混排稀释。
      const genre = input.genre?.trim() ?? '';
      const queryText = genre === '' ? query : `${genre}\n${query}`;
      let embedding: readonly number[];
      try {
        embedding = await embedQuery(provider, queryText);
      } catch (error) {
        logger.warn('推荐查询嵌入失败', { err: errorMessageOf(error) });
        return notAvailable('embedding_failed', true);
      }

      // 过滤三件事：已挂载（SQL 内按 work_refs 排除）、续写源书（只当正文来源不当范本）、
      // 未 ready（SQL 内 status 过滤）。limit = min(10, 剩余名额)——给满了也没法挂。
      const excludeRefIds: string[] = [];
      if (work.sequelSource?.kind === 'ref' && work.sequelSource.refId !== null) {
        excludeRefIds.push(work.sequelSource.refId);
      }
      const hits = await store.searchRefProfiles({
        embedding,
        modelId,
        excludeWorkId: workId,
        excludeRefIds,
        // 调用方 limit（界面翻页/少列）∩ 硬上限 ∩ 剩余名额：三个都满足才返回。
        limit: Math.min(input.limit ?? MAX_REFS_PER_WORK, MAX_REFS_PER_WORK, remainingSlots),
      });
      // 存量书首次推荐时后台补齐画像：已建好的书本轮已出结果，缺的下一轮就有了。
      if (counts.missingRefs > 0) kickRefProfileBackfill('recommend');
      return {
        items: hits.map((hit, index) => ({
          id: hit.refId,
          title: hit.title,
          format: hit.format,
          wordCount: hit.wordCount,
          chapterCount: hit.chapterCount,
          workCount: hit.workCount,
          // 档位是相对排名不是绝对分数：分三位只求「先看哪几本」，不假装是精确相关度。
          tier: index < 3 ? 'primary' : index < 7 ? 'related' : 'reference',
        })),
        remainingSlots,
        limit: MAX_REFS_PER_WORK,
        ...progress,
        degraded: false,
        reason: null,
      };
    },

    async getRefProfileStatus() {
      const store = requireStore();
      const provider = await resolveEmbedding();
      const counts = await store.getRefProfileCounts(provider?.modelId ?? null);
      return { ...counts, embeddingReady: provider !== null };
    },

    async attachRef(workId, refId) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const ref = await store.getRef(refId);
      if (ref === null) throw notFoundError(`参考书 ${refId} 不存在`);

      const items = await store.listRefs(workId);
      const existing = items.find((item) => item.id === refId);
      if (existing !== undefined) {
        return { refId, attached: true, alreadyAttached: true, participate: existing.participate };
      }
      if (items.length >= MAX_REFS_PER_WORK) {
        throw limitError(
          `每部作品最多 ${String(MAX_REFS_PER_WORK)} 本参考书（当前 ${String(items.length)} 本）：先摘除一本再挂载`,
        );
      }
      // 参与开关按设置页的「参考书数量」给：满了就先挂着不参与，
      // 免得悄悄挤掉用户原本在用的书（参与名单按导入时间取前 N 本）。
      const settings = await store.getWorkSettings(workId).catch(() => null);
      const cap = settings?.refCount ?? MAX_REFS_PER_WORK;
      const participating = items.filter((item) => item.participate && item.status === 'ready').length;
      const participate = ref.status === 'ready' && participating < cap;
      await repos.refs.attach(workId, refId, participate);
      return {
        refId,
        attached: true,
        alreadyAttached: false,
        participate,
        ...(participate
          ? {}
          : {
              reason:
                ref.status !== 'ready'
                  ? '这本书还没解析完成，先解析后才能参与融合'
                  : `参与融合已达 ${String(cap)} 本上限，本书已挂载但未参与，可在参考书面板手动开启`,
            }),
      };
    },

    async createRef(input) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(input.workId);
      if (work === null) throw notFoundError(`作品 ${input.workId} 不存在`);
      const count = await store.countRefs(input.workId);
      if (count >= MAX_REFS_PER_WORK) {
        throw limitError(`每部作品最多 ${String(MAX_REFS_PER_WORK)} 本参考书（当前 ${String(count)} 本）`);
      }
      const ext = extname(input.fileName).toLowerCase();
      const format = ext === '.txt' || ext === '.text' ? 'txt' : ext === '.docx' ? 'docx' : ext === '.epub' ? 'epub' : null;
      if (format === null) {
        throw new ApiError(415, 'E_UNSUPPORTED_FORMAT', `不支持的格式：${ext || '(无扩展名)'}（仅 txt/docx/epub）`);
      }
      // 书是库级资产：文件放 library/，同一本书全库只存一份。
      // 文件名给「书名 + 内容哈希前 8 位」，作者在资源管理器里就能认出是哪本，
      // 不必反过来查库（哈希相同即同一本内容，去重语义与 file_hash 一致）。
      const targetDir = join(config.dataDir, 'refs', 'library');
      await mkdir(targetDir, { recursive: true });
      const stagedPath = join(targetDir, `${randomUUID()}.staging`);
      await copyFile(input.filePath, stagedPath);
      const fileHash = await hashFile(stagedPath);
      const existing = await repos.refs.findByHash(fileHash);
      if (existing !== null) {
        // 库里已有同一本：把刚复制的副本丢掉，复用原路径（不重解析、不重嵌入），
        // 也不让旧文件变成没人指的孤儿。
        await unlink(stagedPath).catch(() => undefined);
        await repos.refs.attach(input.workId, existing.id);
        return { refId: existing.id, status: existing.status, reused: true };
      }
      const targetPath = join(targetDir, refFileNameFor({
        title: input.title ?? basename(input.fileName, extname(input.fileName)),
        fileHash,
        format: format as RefFileFormat,
      }));
      await rename(stagedPath, targetPath);
      const created = await repos.refs.create({
        title: input.title ?? basename(input.fileName) ?? basename(targetPath),
        format,
        filePath: targetPath,
        fileHash,
        sizeBytes: input.sizeBytes,
      });
      await repos.refs.attach(input.workId, created.id);
      return { refId: created.id, status: created.status, reused: false };
    },

    async startRefParse(workId, refId) {
      const store = requireStore();
      const repos = requireRepos();
      const ref = await store.getRef(refId);
      if (ref === null) throw notFoundError(`参考书 ${refId} 不存在`);
      // 同一本书被第二个作品挂载：库里已解析好，直接复用（解析+嵌入都不重跑）
      if (ref.status === 'ready') return { taskId: null, reused: true };
      await prepareTask(workId, 'ref_parse');
      await store.setRefParsing(refId);
      const task = await repos.tasks.create({
        workId,
        type: 'ref_parse',
        totalUnits: 1,
        payload: { refId },
      });
      track(
        executeTask(task.id, null, async () => {
          // 主体流水线已搬到 `authoring/ref-ingest.ts`（P1-C C3）：四道关的失败语义
          // （解析失败/超限/无嵌入/向量失败/画像降级）全部在模块内显式化，可单测。
          await runRefIngest(
            { workId, refId, filePath: ref.filePath, title: ref.title },
            {
              importBook: (entry) =>
                importReferenceBook(
                  { refs: repos.refs, uow: repos.uow },
                  {
                    workId,
                    filePath: entry.filePath,
                    refId: entry.refId,
                    ...(entry.title === undefined ? {} : { title: entry.title }),
                  },
                ),
              markFailed: (id, code, message) => repos.refs.markFailed(id, code, message),
              resolveProvider: () => resolveEmbedding(),
              embedChunks: (id, provider) => {
                // 走到这里说明任务体已用 repos.tasks.create 建过任务 → repos 非空 → pool 必非空
                if (pool === null) throw new Error('E_REF_EMBED_FAILED: 无数据库连接');
                return embedRefChunks(asSqlDb(pool), { refId: id, provider, batchSize: 64, concurrency: 4 });
              },
              recordUsage: async (entryWorkId, tokensIn) => {
                await repos.usage
                  .record({ workId: entryWorkId, role: 'embedding', tokensIn, tokensOut: 0, costMicro: 0n })
                  .catch(() => undefined);
              },
              buildProfile: (id, provider) => buildRefProfile({ store, provider, refId: id }),
              warn: (message, meta) => logger.warn(message, meta),
            },
          );
        }),
      );
      return { taskId: task.id };
    },

    async listRefChapters(refId, input) {
      const store = requireStore();
      const ref = await store.getRef(refId);
      if (ref === null) throw notFoundError(`参考书 ${refId} 不存在`);
      return store.listRefChapters(refId, input);
    },

    async getSequelProgress(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      // 梗概数用 COUNT：`listChapterSummaries` 有 200 条上限，几百章的书会永远显示「200/400」。
      const [manuscript, summarizedChapters, pendingSummaryChapters, bible, lastTask] = await Promise.all([
        store.getManuscriptSummary(workId),
        store.countChapterSummaries(workId),
        store.countChaptersWithoutSummaries(workId),
        store.getLatestBible(workId).catch(() => null),
        requireRepos().tasks.findLatest(workId, 'sequel_analyze').catch(() => null),
      ]);
      const openThreads = (bible?.foreshadows ?? []).filter((item) => item.origin === 'sequel');
      const lastResult =
        lastTask === null
          ? null
          : ((lastTask.payload ?? {}) as { readonly result?: Record<string, unknown> }).result ?? null;
      return {
        originKind: work.originKind,
        source: work.sequelSource,
        /** 已落地正文的章数与末章号——续写大纲的起点就是 maxChapterNo + 1。 */
        chapterCount: manuscript.chapterCount,
        maxChapterNo: manuscript.maxChapterNo,
        nextChapterNo: manuscript.maxChapterNo + 1,
        analyzedThroughChapterNo: work.sequelAnalyzedChapterNo,
        summarizedChapters,
        /** 还差梗概的章数（>0 就还能再跑一轮，不必解释为什么"分析完了"却没有线索）。 */
        pendingSummaryChapters,
        recap: work.sequelRecap,
        /** 上一轮的真实结果：哪几章梗概失败、账本/线索失败了几批、窗口是否用满。 */
        lastRun:
          lastTask === null
            ? null
            : { taskId: lastTask.id, status: lastTask.status, errorCode: lastTask.errorCode, result: lastResult },
        threads: {
          total: openThreads.length,
          pending: openThreads.filter((item) => !item.confirmed).length,
        },
      };
    },

    async startSequelAnalyze(workId, input) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const manuscript = await store.getManuscriptSummary(workId);
      if (manuscript.chapterCount === 0) {
        throw new ApiError(
          409,
          'E_STATE_CONFLICT',
          '本作品还没有正文：先把参考书落地成章节或导入旧稿，才能做续写分析',
        );
      }
      const resolvedSequel = await gatewayFor('archive');
      if (resolvedSequel === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法做续写分析', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling } = resolvedSequel;
      await requireExfiltrationAck();

      const templates = await resolveSequelTemplates(workId);
      // 用 COUNT 而不是列表长度：列表有 200 条上限，几百章的书会被永远说成「还有 200 章」。
      const [pendingCount, summaryCount] = await Promise.all([
        store.countChaptersWithoutSummaries(workId),
        store.countChapterSummaries(workId),
      ]);
      const summaryBudget = Math.min(
        Math.max(Math.trunc(Number(input?.summaryBudget ?? SEQUEL_SUMMARY_BATCH)), 1),
        MAX_ARCHIVE_CHAPTERS,
      );
      const summariesThisRun = Math.min(pendingCount, summaryBudget);
      /**
       * 本轮账本/线索要处理多少章：**游标之后**的梗概 + 本轮新写的，上限是窗口。
       * 任务总数按「梗概章 + 账本批 + 线索批」估，分析器按同一口径回报进度——
       * 两处口径不一致时，任务中心会一直停在半满（这正是本轮修掉的问题）。
       */
      const remainingLedger = Math.max(summaryCount - work.sequelAnalyzedChapterNo, 0);
      const ledgerChapters = Math.min(remainingLedger + summariesThisRun, SEQUEL_LEDGER_WINDOW);
      const ledgerBatches =
        Math.ceil(ledgerChapters / SEQUEL_RECAP_BATCH_CHAPTERS) +
        Math.ceil(ledgerChapters / SEQUEL_THREADS_BATCH_CHAPTERS);
      const totalUnits = Math.max(summariesThisRun + ledgerBatches, 1);
      await prepareTask(workId, 'sequel_analyze');
      const task = await repos.tasks.create({
        workId,
        type: 'sequel_analyze',
        totalUnits,
        payload: {
          workId,
          chapterCount: manuscript.chapterCount,
          pendingChapters: pendingCount,
          summaryBudget,
          ledgerChapters,
          analyzedThroughChapterNo: work.sequelAnalyzedChapterNo,
          templateVersionIds: {
            summary: templates.summary.versionId,
            threads: templates.threads.versionId,
            recap: templates.recap.versionId,
          },
        },
      });
      track(
        executeTask(task.id, null, async () => {
          const isAborted = async (): Promise<boolean> => {
            const current = await repos.tasks.getById(task.id).catch(() => null);
            return current?.status === 'cancelled';
          };
          /**
           * 每次模型调用都记一条账（`role='memory'`：续写分析是记忆侧的旁路，不是主笔）。
           * 大纲候选那条路径至今不计量，成本看板对它是瞎的；这两条新链路都是几十分钟级，
           * 再沿袭旧口径就是"花了钱没人答得上来"。
           */
          const recordUsage = async (usage: { tokensIn: number; tokensOut: number }): Promise<void> => {
            if (usage.tokensIn <= 0 && usage.tokensOut <= 0) return;
            const priceRow = await repos.prices
              .resolve(gateway.model, new Date())
              .catch(() => null);
            await repos.usage
              .record({
                workId,
                role: 'memory',
                tokensIn: usage.tokensIn,
                tokensOut: usage.tokensOut,
                costMicro:
                  priceRow === null ? 0n : computeCostMicro({
                    tokensIn: usage.tokensIn,
                    tokensOut: usage.tokensOut,
                    rule: priceRuleFromRow(priceRow),
                  }),
              })
              .catch(() => undefined);
          };
          const outcome = await runSequelAnalyze(
            {
              store,
              gateway,
              sampling,
              templates: {
                summary: templates.summary.content,
                threads: templates.threads.content,
                recap: templates.recap.content,
              },
              recordUsage,
              isAborted,
              // 进度回报：`total_units` 按待处理章数建，不回报就会一路显示「0/N 已完成」。
              // GREATEST 保证只前进——三个阶段各自计数，避免后阶段的小数字把进度写回去。
              onProgress: async (doneUnits: number): Promise<void> => {
                const exec = requireExecutor();
                if (exec === null) return;
                await exec
                  .query('UPDATE tasks SET done_units = GREATEST(done_units, $2), updated_at = now() WHERE id = $1', [
                    task.id,
                    Math.max(doneUnits, 0),
                  ])
                  .catch(() => undefined);
              },
            },
            { workId, workTitle: work.title, summaryBudget },
          );
          logger.info('续写分析收尾', {
            workId,
            taskId: task.id,
            summarized: outcome.summarized,
            summaryFailed: outcome.summaryFailed,
            summaryFailures: outcome.summaryFailures,
            recapThrough: outcome.recapThroughChapterNo,
            recapFailedBatches: outcome.recapFailedBatches,
            threadsFailedBatches: outcome.threadsFailedBatches,
            ledgerWindowFull: outcome.ledgerWindowFull,
            facts: `${String(outcome.factsCreated)}新增/${String(outcome.factsSkipped)}重复`,
            threads: `${String(outcome.threadsCreated)}条待确认/${String(outcome.threadCandidates)}条候选`,
            aborted: outcome.aborted,
          });
          // 本轮结果写进任务 payload：界面要能回答「上一轮哪几章失败、账本断在哪」，
          // 而不是只看到一个数字或一句「已更新」。失败原因最多留 20 条，够定位不必塞满。
          await requireExecutor()
            ?.query(
              `UPDATE tasks
                  SET payload_json = coalesce(payload_json, '{}'::jsonb) || jsonb_build_object('result', $2::jsonb),
                      done_units = total_units,
                      updated_at = now()
                WHERE id = $1`,
              [
                task.id,
                JSON.stringify({
                  summarized: outcome.summarized,
                  summaryFailed: outcome.summaryFailed,
                  summaryFailures: outcome.summaryFailures.slice(0, 20),
                  recapBatches: outcome.recapBatches,
                  recapFailedBatches: outcome.recapFailedBatches,
                  threadsBatches: outcome.threadsBatches,
                  threadsFailedBatches: outcome.threadsFailedBatches,
                  ledgerWindowFull: outcome.ledgerWindowFull,
                  recapThroughChapterNo: outcome.recapThroughChapterNo,
                  threadsCreated: outcome.threadsCreated,
                  aborted: outcome.aborted,
                }),
              ],
            )
            .catch(() => undefined);

          const failuresBrief = outcome.summaryFailures
            .slice(0, 5)
            .map((item) => `第 ${String(item.chapterNo)} 章（${item.code}）`)
            .join('、');
          if (outcome.summarized === 0 && outcome.summaryFailed > 0) {
            // 一条梗概都没拿到 = 模型没答上来（或全被截断），这不能算成功
            throw new Error(`梗概抽取全部失败（${String(outcome.summaryFailed)} 章）：${failuresBrief}`);
          }
          // 账本/线索整段失败也要判失败：这两本账是续写的核心产出，全空却报「成功」就是在骗人。
          if (outcome.recapFailedBatches > 0 && outcome.recapBatches === 0) {
            throw new Error(
              `前情账本 ${String(outcome.recapFailedBatches)} 批全部失败：本轮没有事实落库，重跑会从同一个游标继续`,
            );
          }
          if (outcome.threadsFailedBatches > 0 && outcome.threadsBatches === 0) {
            throw new Error(
              `未回收线索 ${String(outcome.threadsFailedBatches)} 批全部失败：线索板本轮没有新增，重跑不会重复烧同一批`,
            );
          }
        }),
      );
      return {
        taskId: task.id,
        pendingChapters: pendingCount,
        chapterCount: manuscript.chapterCount,
        nextChapterNo: manuscript.maxChapterNo + 1,
        analyzedThroughChapterNo: work.sequelAnalyzedChapterNo,
        /** 本轮梗概上限：界面的「本轮最多处理 N 章」必须用这个数，不能用全部待办数。 */
        summaryBudget,
      };
    },

    async confirmSequelThreads(workId, ids) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const result = await store.confirmBibleForeshadows(workId, ids === undefined ? {} : { ids });
      return {
        confirmed: result.confirmed,
        bibleVersion: result.bible.version,
        remaining: result.bible.foreshadows.filter((item) => !item.confirmed).length,
      };
    },

    async getFusionPlans(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const [latest, adopted, settings, refs, effective] = await Promise.all([
        store.getLatestFusionPlan(workId),
        store.getAdoptedFusionPlan(workId),
        store.getWorkSettings(workId),
        store.listRefs(workId),
        store.listParticipatingRefIds(workId),
      ]);
      const excluded = explainFusionExclusions(
        refs.filter((ref) => effective.includes(ref.id) === false).map((ref) => ({
          id: ref.id,
          title: ref.title,
          status: ref.status,
          participate: ref.participate,
        })),
        effective,
        settings?.refCount ?? 3,
      );
      return {
        latest,
        adopted,
        effectiveRefIds: effective,
        excluded,
        refCount: settings?.refCount ?? 3,
        imitationStrength: settings?.imitationStrength ?? 'medium',
        attachedCount: refs.length,
      };
    },

    async resolveStyleDashboard(workId) {
      const store = requireStore();
      // 四条读相互独立，一次并行取齐；任何一条失败都按缺省兜底（仪表盘只读，
      // 不能因为 pipeline 表缺行就让整页打不开）。聚合口径全在纯函数里。
      const [settings, pipeline, adopted, participating] = await Promise.all([
        store.getWorkSettings(workId).catch(() => null),
        store.getPipeline(workId).catch(() => null),
        store.getAdoptedFusionPlan(workId).catch(() => null),
        store.listParticipatingRefIds(workId).catch(() => [] as readonly string[]),
      ]);
      return buildStyleDashboard({
        imitationStrength: settings?.imitationStrength ?? 'medium',
        stylePresetId: settings?.stylePreset ?? null,
        pipeline,
        adopted:
          adopted === null
            ? null
            : { plans: adopted.plans, selectedOrdinal: adopted.selectedOrdinal },
        participatingRefIds: participating,
      });
    },

    async startFusionPlans(workId, input) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const prompt = normalizeFusionPrompt(input?.prompt);
      if (prompt === '') throw validationError('prompt 不能为空（先写你想写成什么样子）');

      const requestedIds = await resolveRequestedRefIds(workId, input?.refIds);
      const refs = await store.listRefs(workId);
      const titleById = new Map(refs.map((ref) => [ref.id, ref.title]));
      const statusById = new Map(refs.map((ref) => [ref.id, ref]));
      const settings = await store.getWorkSettings(workId);
      // 参与集合的唯一口径：`listParticipatingRefIds` = 勾选 ∩ 已解析 ∩ 按导入顺序取前 ref_count 本。
      // 这里不能自己按 participate 过滤——那样会绕过 `ref_count` 截断，
      // 作者勾了 3 本、实际只融 2 本，而界面报告显示"3 本都在融合"。
      const participating = await store.listParticipatingRefIds(workId);
      const participatingSet = new Set(participating);
      const effectiveIds = requestedIds.filter((refId) => participatingSet.has(refId));
      // 截断在这里必须点名：requestedIds 是作者勾选的全集，effectiveIds 才是真正进上下文的。
      // 不写进 source_json 并在界面回显，"我明明选了 5 本"就没有答案可给。
      const excluded = explainFusionExclusions(
        requestedIds
          .filter((refId) => !effectiveIds.includes(refId))
          .map((refId) => ({
            id: refId,
            title: titleById.get(refId) ?? '',
            status: statusById.get(refId)?.status ?? 'pending',
            participate: statusById.get(refId)?.participate ?? false,
          })),
        effectiveIds,
        settings?.refCount ?? 3,
      );
      if (effectiveIds.length === 0) {
        throw limitError('仿写至少需要一本「已解析完成且参与融合」的参考书', { excluded });
      }

      const resolvedFusion = await gatewayFor('outline');
      if (resolvedFusion === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法生成融合方案', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling } = resolvedFusion;
      await requireExfiltrationAck();
      const template = await resolveTaskTemplate(workId, 'L4.fusion_plan', {
        content: L4_FUSION_PLAN_TEMPLATE_V1,
        versionId: 'builtin-l4-fusion-plan-v1',
      });

      const context = await buildOutlineCandidateContext({
        workId,
        level: 'L0',
        prompt,
        refIds: effectiveIds,
        parent: null,
        work,
      });
      const catalog = buildFusionCatalog(effectiveIds.map((refId) => ({ id: refId, title: titleById.get(refId) ?? '' })));

      await prepareTask(workId, 'fusion_plan_generate');
      const batch = await store.createFusionPlan({
        workId,
        prompt,
        source: {
          requestedRefIds: requestedIds,
          effectiveRefIds: effectiveIds,
          excluded,
          archiveIds: context.archiveIds,
          passageRefIds: context.passageRefIds,
          templateKey: 'L4.fusion_plan',
          templateVersionId: template.versionId,
          orientations: FUSION_ORIENTATIONS.map((item) => item.key),
        },
      });
      const task = await repos.tasks.create({
        workId,
        type: 'fusion_plan_generate',
        totalUnits: FUSION_PLAN_COUNT,
        payload: { planId: batch.id, effectiveRefIds: effectiveIds },
      });
      await store.updateFusionPlan(batch.id, { taskId: task.id });

      track(
        executeTask(task.id, null, async () => {
          const plans: FusionPlanItem[] = [];
          const failures: string[] = [];
          // 三案各调一次；坏 JSON / 漏角色都是"这一次没听话"，重问一次通常就对了
          const RETRYABLE = /不是合法 JSON|不是 JSON 对象|截断|漏了|没有可用的角色分配|只能有一个|缺少 oneLiner|英文输出/u;
          for (const [index, orientation] of FUSION_ORIENTATIONS.entries()) {
            let lastFailure = '';
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                const systemContent = renderTemplate(
                  template.content,
                  {
                    workTitle: work.title,
                    planNo: index + 1,
                    planCount: FUSION_PLAN_COUNT,
                    orientation: orientation.key,
                    orientationLabel: orientation.label,
                    orientationDirective: orientation.directive,
                    userBrief: prompt,
                    referenceCatalog: catalog,
                    referenceDigest: context.referenceDigest,
                    referenceExcerpts: context.referenceExcerpts,
                  },
                  { strict: false },
                );
                const result = await gateway.streamChat({
                  messages: [
                    { role: 'system', content: systemContent },
                    { role: 'user', content: `请给出「${orientation.label}」这一份方案。只输出 JSON。` },
                  ],
                  temperature: Math.min(0.55 + index * 0.1, 0.85),
                  maxTokens: 1_800,
                  sampling,
                });
                await repos.usage
                  .record({
                    workId,
                    role: 'memory',
                    tokensIn: result.usage.tokensIn,
                    tokensOut: result.usage.tokensOut,
                    costMicro: 0n,
                  })
                  .catch(() => undefined);
                const plan = parseFusionPlanOutput(result.text, {
                  ordinal: plans.length + 1,
                  orientation: orientation.key,
                  expectedRefIds: effectiveIds,
                  titleById,
                  finishReason: result.finishReason,
                });
                const invalid = validateFusionPlan(plan, effectiveIds, orientation, { titleById });
                if (invalid !== null) throw new Error(invalid);
                plans.push(plan);
                await store.updateFusionPlan(batch.id, { plans });
                // 三案分三次调用：任务中心要按份数报进度，不能停在 0/3 直到结束
                await requireExecutor()
                  ?.query(
                    'UPDATE tasks SET done_units = GREATEST(done_units, $2), updated_at = now() WHERE id = $1',
                    [task.id, plans.length],
                  )
                  .catch(() => undefined);
                lastFailure = '';
                break;
              } catch (error) {
                lastFailure = errorMessageOf(error);
                if (attempt === 0 && !RETRYABLE.test(lastFailure)) break;
              }
            }
            if (lastFailure !== '') failures.push(`${orientation.label}：${lastFailure}`);
          }
          if (plans.length === 0) throw new Error(`融合方案全部失败：${failures.join('；')}`);
          await store.updateFusionPlan(batch.id, {
            plans,
            source: { ...batch.source, generated: plans.length, failures },
          });
        }),
      );
      return { planId: batch.id, taskId: task.id, effectiveRefIds: effectiveIds, excluded };
    },

    async adoptFusionPlan(planId, ordinal) {
      const store = requireStore();
      if (!Number.isInteger(ordinal) || ordinal <= 0) throw validationError('ordinal 必须是正整数');
      const found = await store.getFusionPlan(planId);
      if (found === null) throw notFoundError(`融合方案 ${planId} 不存在`);
      const chosen = found.plans.find((item) => item.ordinal === ordinal);
      if (chosen === undefined) throw new ApiError(409, 'E_STATE_CONFLICT', `方案 ${String(ordinal)} 不存在`);
      // 强度按方案建议落库；作者之后仍可在设置页改（方案定向、强度定量，两件事）
      return store.adoptFusionPlan(planId, ordinal, { imitationStrength: chosen.recommendedStrength });
    },

    async discardFusionPlan(planId) {
      const store = requireStore();
      return store.discardFusionPlan(planId);
    },

    async deleteRef(workId, refId) {
      const store = requireStore();
      const ref = await store.getRef(refId);
      if (ref === null) throw notFoundError(`参考书 ${refId} 不存在`);
      const refs = requireRepos().refs;
      const { otherWorks } = await refs.detach(workId, refId);
      // 还有别的作品挂着 → 只摘不删；最后一本才把库中书与文件一起清掉
      if (otherWorks > 0) return { deleted: true, detached: true };
      const filePath = await store.deleteRef(refId);
      if (filePath !== null) await unlink(filePath).catch(() => undefined);
      return { deleted: true, detached: false };
    },

    async detachRef(workId, refId) {
      const store = requireStore();
      const ref = await store.getRef(refId);
      if (ref === null) throw notFoundError(`参考书 ${refId} 不存在`);
      const { otherWorks } = await requireRepos().refs.detach(workId, refId);
      // 与 deleteRef 的区别：库中书与文件一律保留，别的作品（或以后）还能挂
      return { refId, detached: true, otherWorks };
    },

    async setRefParticipate(workId, refId, participate) {
      const store = requireStore();
      const ref = await store.getRef(refId);
      if (ref === null) throw notFoundError(`参考书 ${refId} 不存在`);
      if (participate && ref.status !== 'ready') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '只有解析成功的参考书才能参与融合');
      }
      if (participate) {
        const settings = await store.getWorkSettings(workId).catch(() => null);
        const cap = settings?.refCount ?? MAX_REFS_PER_WORK;
        const items = await store.listRefs(workId);
        const current = items.filter((item) => item.participate && item.status === 'ready').length;
        if (current >= cap) {
          throw limitError(
            `参与融合的参考书已达上限 ${String(cap)} 本（当前 ${String(current)} 本）：先关掉另一本，或到设置页调整「参考书数量」`,
          );
        }
      }
      const updated = await store.setRefParticipate(workId, refId, participate);
      if (!updated) throw notFoundError(`参考书 ${refId} 未挂在该作品上`);
      return { refId, participate };
    },

    async startArchiveExtraction(workId, options) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const resolvedArchive = await gatewayFor('archive');
      if (resolvedArchive === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法抽取档案', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling: archiveSamplingOfRoute } = resolvedArchive;
      await requireExfiltrationAck();
      // 两个来源：
      // - reference：参与融合的参考书（原有口径，一本一档）；
      // - own：本作品自己的章节（当前版本）——这是「先写正文、再反推档案」的路径，
      //   此前只有导入自己的稿件，而那条路径只写**空档案**（characters/relations 都是 []），
      //   等于新作者必须先挂一本参考书才能有档案，说不通。
      const resumeRunId = options?.resumeRunId;
      const resume =
        resumeRunId === undefined ? null : await store.getExtractionRun(resumeRunId);
      if (resumeRunId !== undefined && resume === null) {
        throw notFoundError(`抽取运行 ${resumeRunId} 不存在`);
      }
      if (resume !== null && resume.run.workId !== workId) {
        throw notFoundError(`抽取运行 ${resume.run.id} 不属于作品 ${workId}`);
      }
      if (resume !== null && resume.run.status === 'running') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '该抽取正在进行中，不能重复续跑');
      }
      // 续跑沿用上次的来源。优先读 run.source（书删了收据会变 NULL，不能只靠收据）；
      // 旧数据没有 source 时再按收据推断。
      const sourceFromRun =
        resume === null
          ? null
          : (resume.run.source ??
            (resume.steps.length === 0
              ? null
              : resume.steps.every((step) => step.refId === null)
                ? 'own'
                : 'reference'));
      const source: 'reference' | 'own' =
        sourceFromRun ?? (options?.source === 'own' ? 'own' : 'reference');
      // 参与集合：首跑取当前勾选；续跑优先用上次收据里的书，避免中途改勾选导致续跑丢书
      let participating: readonly string[] = [];
      if (source === 'reference') {
        const fromSteps =
          resume === null
            ? []
            : [
                ...new Set(
                  resume.steps
                    .map((step) => step.refId)
                    .filter((refId): refId is string => refId !== null),
                ),
              ];
        participating =
          fromSteps.length > 0 ? fromSteps : await store.listParticipatingRefIds(workId);
        if (participating.length === 0) {
          throw new ApiError(409, 'E_STATE_CONFLICT', '没有参与融合的已解析参考书，无法抽取档案（在参考书面板开启参与）');
        }
      }

      // 逐章正文：ref_chunks 按章拼接（不读原文件）。
      // 单次运行的章节总量是成本天花板（PRD「别一次抽整本书」），多本时**按本均分**：
      // 此前只按整表 LIMIT 200，第二、三本会被整本截掉，且排序键是随机 uuid，谁被截掉都不可复现。
      // `run.total_chapters` 记**全部可抽章节**（不是本批），剩余 = total - done - skipped，
      // 这样 200 章上限之外的章节也能通过「继续抽取」看到并处理。
      const perBookCap = Math.max(
        1,
        Math.floor(MAX_ARCHIVE_CHAPTERS / Math.max(participating.length, 1)),
      );
      interface ExtractionSourceRow extends Record<string, unknown> {
        ref_id: string;
        chapter_no: number;
        title: string | null;
        body: string;
        /** C6（0067）：own 分支的当前版本 id，增量判重用。 */
        version_id?: string | null;
      }
      const executor = requireExecutor();
      const totalResult =
        source === 'own'
          ? await executor.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM chapters c
                WHERE c.work_id = $1 AND c.deleted_at IS NULL AND c.current_version_id IS NOT NULL`,
              [workId],
            )
          : await executor.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM ref_chapters rch
                WHERE rch.ref_id = ANY($1::uuid[]) AND rch.role = 'content'`,
              [participating],
            );
      const totalChapters = Number(totalResult.rows[0]?.n ?? 0);

      const chapterRows =
        source === 'own'
          ? await executor.query<ExtractionSourceRow>(
              // 自有稿件：按章号取当前版本；`ref_id` 用 workId 占位（下游只拿它做分组键，
              // 真正的 ref_id 在 createArchive 时按 source 决定是 null 还是书 id）
              resume === null
                ? `SELECT $1::uuid AS ref_id, c.chapter_no, c.title, v.body, v.id AS version_id
                     FROM chapters c
                     JOIN chapter_versions v ON v.id = c.current_version_id
                    WHERE c.work_id = $1 AND c.deleted_at IS NULL
                    ORDER BY c.chapter_no
                    LIMIT $2`
                : `SELECT $1::uuid AS ref_id, c.chapter_no, c.title, v.body, v.id AS version_id
                     FROM chapters c
                     JOIN chapter_versions v ON v.id = c.current_version_id
                    WHERE c.work_id = $1 AND c.deleted_at IS NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM archive_extraction_steps s
                         WHERE s.run_id = $3 AND s.ref_id IS NULL AND s.chapter_no = c.chapter_no
                           AND (s.status = 'done' OR (s.status = 'skipped' AND s.error_code = 'E_ARCHIVE_EMPTY'))
                      )
                    ORDER BY c.chapter_no
                    LIMIT $2`,
              resume === null
                ? [workId, MAX_ARCHIVE_CHAPTERS]
                : [workId, MAX_ARCHIVE_CHAPTERS, resume.run.id],
            )
          : await executor.query<ExtractionSourceRow>(
              resume === null
                ? `SELECT ref_id, chapter_no, title, body
                     FROM (
                       SELECT rc.ref_id, rch.idx + 1 AS chapter_no, rch.title,
                              string_agg(rc.body, '' ORDER BY rc.idx) AS body,
                              ROW_NUMBER() OVER (PARTITION BY rc.ref_id ORDER BY rch.idx) AS rn
                         FROM ref_chunks rc
                         JOIN ref_chapters rch ON rch.id = rc.ref_chapter_id
                        WHERE rc.ref_id = ANY($1::uuid[]) AND rch.role = 'content'
                        GROUP BY rc.ref_id, rch.idx, rch.title
                     ) t
                    WHERE rn <= $2
                    ORDER BY ref_id, chapter_no`
                : `SELECT ref_id, chapter_no, title, body
                     FROM (
                       SELECT rc.ref_id, rch.idx + 1 AS chapter_no, rch.title,
                              string_agg(rc.body, '' ORDER BY rc.idx) AS body,
                              ROW_NUMBER() OVER (PARTITION BY rc.ref_id ORDER BY rch.idx) AS rn
                         FROM ref_chunks rc
                         JOIN ref_chapters rch ON rch.id = rc.ref_chapter_id
                        WHERE rc.ref_id = ANY($1::uuid[]) AND rch.role = 'content'
                          AND NOT EXISTS (
                            SELECT 1 FROM archive_extraction_steps s
                             WHERE s.run_id = $3 AND s.ref_id = rc.ref_id
                               AND s.chapter_no = rch.idx + 1
                               AND (s.status = 'done' OR (s.status = 'skipped' AND s.error_code = 'E_ARCHIVE_EMPTY'))
                          )
                        GROUP BY rc.ref_id, rch.idx, rch.title
                     ) t
                    WHERE rn <= $2
                    ORDER BY ref_id, chapter_no`,
              resume === null ? [participating, perBookCap] : [participating, perBookCap, resume.run.id],
            );
      if (chapterRows.rows.length === 0) {
        throw new ApiError(
          409,
          'E_STATE_CONFLICT',
          resume !== null
            ? '没有剩余章节可继续抽取'
            : source === 'own'
              ? '本作品还没有正文，无法抽取档案'
              : '参考书没有可用章节，无法抽取档案',
        );
      }

      /**
       * C6 增量抽取：own 来源 + 全新跑 + 显式开启时，先判「哪章不用重抽」。
       * 口径：没变（哈希/版本一致）→ 复用；改动 ≤20%（句段 diff）→ 复用；
       * 其余（新章/大改）照抽。参考书是死的（均匀抽一次就完）不做增量；
       * 续跑是同一轮的继续，也不做。复用章在本轮补 skipped/E_ARCHIVE_UNCHANGED 收据，
       * 档案与上一轮合并——复用章的实体不会从新档案里消失。
       */
      // 收据留痕要用「全部章」的哈希/版本（含被复用跳过的章），过滤前先留档
      const chapterRowsBeforeIncremental = [...chapterRows.rows];
      // 过滤不原地改 query 结果（rows 只读），用独立变量承载「本轮要抽的章」
      let extractionRows: ExtractionSourceRow[] = [...chapterRows.rows];
      const incrementalEnabled = source === 'own' && resume === null && options?.incremental === true;
      const incrementalReused: { chapterNo: number; reason: string; changedRatio: number | null }[] = [];
      let incrementalPlan: readonly IncrementalVerdict[] = [];
      if (incrementalEnabled) {
        const lastRun = await store.getLatestExtractionRun(workId).catch(() => null);
        const lastDetail =
          lastRun !== null && lastRun.status === 'completed' && lastRun.source === 'own'
            ? await store.getExtractionRun(lastRun.id).catch(() => null)
            : null;
        const prevSteps = (lastDetail?.steps ?? []).filter((step) => step.status === 'done');
        if (prevSteps.length > 0) {
          // 只有版本不同的章才需要旧正文算 diff；哈希/版本一致在纯函数里就短路了
          const oldVersionIds = [
            ...new Set(
              prevSteps
                .map((step) => step.versionId)
                .filter((id): id is string => id !== null),
            ),
          ];
          const oldBodies = new Map<string, string>();
          if (oldVersionIds.length > 0) {
            const oldRows = await executor
              .query<{ id: string; body: string }>(
                'SELECT id, body FROM chapter_versions WHERE id = ANY($1::uuid[])',
                [oldVersionIds],
              )
              .catch(() => ({ rows: [] as { id: string; body: string }[] }));
            for (const row of oldRows.rows) oldBodies.set(row.id, row.body);
          }
          incrementalPlan = planIncrementalExtraction(
            chapterRows.rows.map((row) => ({
              chapterNo: row.chapter_no,
              body: row.body,
              versionId: row.version_id ?? null,
            })),
            prevSteps.map((step) => ({
              chapterNo: step.chapterNo,
              contentHash: step.contentHash,
              versionId: step.versionId,
              body: step.versionId !== null ? (oldBodies.get(step.versionId) ?? null) : null,
            })),
          );
          for (const verdict of incrementalPlan) {
            if (verdict.decision === 'reuse') {
              incrementalReused.push({
                chapterNo: verdict.chapterNo,
                reason: verdict.reason ?? '',
                changedRatio: verdict.changedRatio,
              });
            }
          }
          if (incrementalReused.length > 0) {
            const reuseSet = new Set(incrementalReused.map((item) => item.chapterNo));
            extractionRows = extractionRows.filter((row) => !reuseSet.has(row.chapter_no));
            logger.info('增量抽取：跳过与上一轮一致的章节', {
              workId,
              reused: incrementalReused.length,
              plannedBatch: extractionRows.length,
            });
          }
        }
      }
      // 任务总量按「复用 + 抽取」合计：进度条把复用章也算作已处理，否则永远走不满。
      const plannedBatchSize =
        incrementalEnabled && incrementalReused.length > 0
          ? extractionRows.length + incrementalReused.length
          : chapterRows.rows.length;

      await prepareTask(workId, 'archive_extract');
      const task = await repos.tasks.create({
        workId,
        type: 'archive_extract',
        totalUnits: plannedBatchSize,
        payload: {
          workId,
          chapters: plannedBatchSize,
          source,
          ...(incrementalEnabled ? { incremental: true, reused: incrementalReused.length } : {}),
          ...(resume === null ? {} : { resumeRunId: resume.run.id }),
        },
      });
      const run =
        resume === null
          ? await store.createExtractionRun({
              workId,
              taskId: task.id,
              source,
              totalChapters,
            })
          : await store.resumeExtractionRun(resume.run.id, {
              totalChapters,
              taskId: task.id,
            });
      /**
       * 全新一次抽取（不是续跑）才作废上一轮还没裁决的提案。
       * `entity_proposals` 有 UNIQUE (work_id, kind, name)：同名实体会被新一轮覆盖，
       * 但这一轮没再抽出的旧实体一直挂在 pending，作者可以照着已经不成立的证据点「批准」，
       * 把脏设定写进圣经。续跑不作废——那是同一轮的继续。
       */
      const expiredProposals =
        resume === null ? (await store.expirePendingEntityProposals(workId)).expired : 0;
      const resumeStartedAt = resume?.run.createdAt.getTime() ?? null;

      track(
        executeTask(task.id, null, async () => {
          // 续跑时在原有收据上累加；失败章不算「跳过」，否则它永远不会被重试
          let doneChapters = resume?.steps.filter((step) => step.status === 'done').length ?? 0;
          let skippedChapters =
            resume?.steps.filter(
              (step) => step.status === 'skipped' && step.errorCode === 'E_ARCHIVE_EMPTY',
            ).length ?? 0;
          let wasAborted = false;
          /**
           * 上游熔断：模型服务死了以后，一章只要 3 毫秒就失败。不拦的话整批会被记成一堆
           * 「跳过」、任务还以 completed 收尾（2026-11-03 实测：主笔进程被回收，196 个单元里
           * 194 个瞬间 skipped/E_UPSTREAM，任务显示完成，实际只抽了 1 章）。
           */
          let outageSeen: ExtractionOutage | null = null;
          /**
           * 作者点「取消抽取」是为了停花钱（PRD v1.10）。任务状态写在库里，执行器跑在内存里，
           * 两者不同步的话「cancelled」就只是个标签——实测取消后执行器仍一路跑到 ch30。
           * 每章开头查一次：命中即停手，本章不写收据，续跑会重抽它。
           */
          const isAborted = async (): Promise<boolean> => {
            const current = await repos.tasks.getById(task.id).catch(() => null);
            return current?.status === 'cancelled';
          };
          /**
           * 显存让位：档案抽取整批一次都不需要嵌入（这条路径零 `embed` 调用，实测把嵌入停
           * 十分钟也没东西把它载回来），而主笔与嵌入模型挤同一张显存卡——实测共存 225 s/章、
           * 独占 41–48 s/章。写正文那条链路要查询向量（own-recall / ref-recall），所以只在这里让。
           * 不主动预热：Ollama 在下次真实嵌入请求时自己把模型载回来，那就是「该运行时再自动启动」。
           * 卸不掉（服务没起、版本不认）只记一行日志，绝不拦批次——让位是加速，不是前置条件。
           */
          const embeddingConfig = await resolveEmbeddingConfig();
          if (
            embeddingConfig !== null &&
            shouldParkEmbeddingForLocalWriter({
              chatBaseUrl: resolvedArchive.baseUrl,
              embeddingBaseUrl: embeddingConfig.baseUrl,
              embeddingModel: embeddingConfig.modelName,
            })
          ) {
            // 让位统一走资源调度器的唯一入口（它内部负责解析嵌入配置与容错）
            const parked = await getSharedResourceScheduler().yieldEmbedding('档案抽取');
            logger.info(`档案抽取开始前让嵌入让位：${parked.note}`, { workId, taskId: task.id });
          }
          try {
            // C6：正文哈希与版本 id 的查表（增量收据留痕用，旧轮没有这两列时写 null）
            const hashByChapter = new Map(
              chapterRowsBeforeIncremental.map((row) => [row.chapter_no, chapterBodyHash(row.body)] as const),
            );
            const versionByChapter = new Map(
              chapterRowsBeforeIncremental.map((row) => [row.chapter_no, row.version_id ?? null] as const),
            );
            const onStep = async (receipt: ExtractionStepReceipt): Promise<void> => {
              await store.recordExtractionStep({
                runId: run.id,
                // 自有稿件的 `ref_id` 占位是 workId，只用于分组；收据表的外键指向 refs，必须写 NULL
                refId: source === 'reference' ? receipt.refId : null,
                chapterNo: receipt.chapterNo,
                status: receipt.status,
                attempt: receipt.attempts,
                items: {
                  characters: receipt.characters,
                  relations: receipt.relations,
                  world: receipt.world,
                },
                tokensIn: receipt.tokensIn,
                tokensOut: receipt.tokensOut,
                durationMs: receipt.durationMs,
                errorCode: receipt.errorCode,
                contentHash: hashByChapter.get(receipt.chapterNo) ?? null,
                versionId: versionByChapter.get(receipt.chapterNo) ?? null,
              });
              const chapterSummary = receipt.summary?.trim() ?? '';
              // 只有参考书才有 ref_chapters.summary 可回填；自存稿件的章摘要在 chapters 侧，不在这里写
              if (source === 'reference' && chapterSummary !== '') {
                // 章级归类：本章梗概回填 summary（架构 §8.1 粗召回缺的就是这个生产者）；
                // 失败只留痕，绝不把已成功的抽取拖成失败。
                await requireExecutor()
                  .query(
                    `UPDATE ref_chapters
                        SET summary = $3, updated_at = now()
                      WHERE ref_id = $1 AND idx = $2`,
                    [receipt.refId, receipt.chapterNo - 1, chapterSummary],
                  )
                  .catch((error: unknown) =>
                    logger.warn(
                      `章节摘要回填失败（不影响抽取）：ref=${receipt.refId} ch=${String(receipt.chapterNo)} ${(error as Error).message}`,
                    ),
                  );
              }
              await requireExecutor()
                .query(
                  `UPDATE tasks
                      SET done_units = LEAST(total_units, done_units + 1),
                          current_unit = $2, heartbeat_at = now(), updated_at = now()
                    WHERE id = $1`,
                  [task.id, `ch${String(receipt.chapterNo)}`],
                )
                .catch(() => undefined);
            };

            /**
             * 每本参考书各得一份档案。
             * 合并端 `merge.ts` 按同名去重：跨本一起抽会把 A 书的「沈砚」与 B 书的「沈砚」
             * 并成一条，文风特征与样本也被跨本平均——按书分档才能各本声线独立可溯。
             */
            // C6 增量：复用章先补收据（skipped/E_ARCHIVE_UNCHANGED），任务进度同步推进；
            // 复用章不进 extractArchive——它们的钱已经在上一轮付过。
            for (const item of incrementalReused) {
              await onStep({
                refId: workId,
                chapterNo: item.chapterNo,
                status: 'skipped',
                attempts: 0,
                characters: 0,
                relations: 0,
                world: 0,
                tokensIn: 0,
                tokensOut: 0,
                durationMs: 0,
                errorCode: 'E_ARCHIVE_UNCHANGED',
                summary: null,
              });
            }
            if (incrementalReused.length > 0) {
              skippedChapters += incrementalReused.length;
            }
            // reference 一本一档；own 只有一组（用 workId 作分组键）
            const groups = source === 'own' ? [workId] : participating;
            for (const groupId of groups) {
              const rows = extractionRows.filter((row) => row.ref_id === groupId);
              if (rows.length === 0) continue;
              const result = await extractArchive({
                gateway,
                chapters: rows.map((row) => ({
                  refId: row.ref_id,
                  chapterNo: row.chapter_no,
                  title: row.title,
                  body: row.body,
                })),
                onStep,
                isAborted,
                sampling: archiveSamplingOfRoute,
                // C6 抽样：>100 章时文风样本按 1/5 收（结构化照常全量）
                styleSampleStride: styleSampleStrideFor(totalChapters),
              });

              const extraction = result.extraction;
              // 续跑只抽剩余章节：新档案必须与「本次 run 已产出的上一版」合并，
              // 否则续跑会把前几批的人物/世界观冲掉（档案版本是增量，不是重放）。
              // C6 增量同理：复用章的实体住在上一轮档案里，新档案必须合并它，
              // 否则「这轮只抽了 3 个改动章」会产出一份只剩 3 章信息的残缺档案。
              const previous =
                resume === null
                  ? // 增量分支的 source 必为 'own'（incrementalEnabled 的合取项），
                    // 直接给 null——这里写 `source === 'reference' ? …` 会被 TS 判为死代码
                    incrementalEnabled && incrementalReused.length > 0
                    ? await store.getLatestArchive(workId, null).catch(() => null)
                    : null
                  : await store.getLatestArchive(
                      workId,
                      source === 'reference' ? groupId : null,
                    );
              const baseExtraction =
                previous !== null &&
                (resumeStartedAt !== null
                  ? previous.createdAt.getTime() >= resumeStartedAt
                  : incrementalEnabled && incrementalReused.length > 0)
                  ? archiveAsExtraction(previous)
                  : null;
              const combined =
                baseExtraction === null ? extraction : mergeExtraction(baseExtraction, extraction);
              const styleSamples = combined.style?.samples.join('\n') ?? '';
              const styleMetrics =
                styleSamples.trim() === ''
                  ? null
                  : computeStyleMetrics(styleSamples).metrics;

              await store.createArchive(workId, {
                // 自有稿件的档案不挂书（`archives.ref_id` 可空，0022 迁移已按此设计）
                refId: source === 'reference' ? groupId : null,
                sourceKind: source === 'reference' ? 'reference' : 'own_manuscript',
                plotSummary: combined.plotSummary,
                characters: combined.characters.map((character) => ({
                  name: character.name,
                  aliases: character.aliases.length === 0 ? null : character.aliases,
                  role: character.role,
                  identity: character.identity,
                  traits: character.traits,
                  speech: character.speech,
                  firstChapterNo: character.firstChapterNo,
                  confidence: character.confidence,
                  evidence: character.evidence,
                })),
                relations: combined.relations.map((relation) => ({
                  fromName: relation.fromName,
                  relation: relation.relation,
                  toName: relation.toName,
                  confidence: relation.confidence,
                  evidence: relation.evidence,
                })),
                world: combined.world.map((item) => ({
                  name: item.name,
                  rule: item.rule,
                  taboo: item.taboo,
                  evidence: item.evidence,
                })),
                style:
                  combined.style === null
                    ? null
                    : {
                        avgSentenceLen: styleMetrics?.avgSentenceLen ?? null,
                        sentenceCv: styleMetrics?.sentenceCv ?? null,
                        dialogueRatio: styleMetrics?.dialogueRatio ?? null,
                        metaphorDensity: combined.style.metaphorDensity,
                        idiomDensity: combined.style.idiomDensity,
                        pov: combined.style.pov,
                        paragraphRhythm: combined.style.paragraphRhythm,
                        features: combined.style.features,
                        samples: combined.style.samples,
                      },
              });

              // 新实体进「待确认」：审批后才写入设定圣经（A-08 最小版）。
              // 提案按 (work, 书, kind, 名字) 唯一：两本书的同名人物各留一条，来源可溯。
              await store.createEntityProposals({
                workId,
                runId: run.id,
                // 来源书随提案落库：两本书的同名人物各留一条，审批时能看见出处
                refId: source === 'reference' ? groupId : null,
                characters: extraction.characters.map((character) => ({
                  name: character.name,
                  payload: {
                    name: character.name,
                    aliases: character.aliases,
                    role: character.role,
                    identity: character.identity,
                    traits: character.traits,
                    speech: character.speech,
                    firstChapterNo: character.firstChapterNo,
                  },
                })),
                world: extraction.world.map((item) => ({
                  name: item.name,
                  payload: { name: item.name, rule: item.rule, taboo: item.taboo },
                })),
              });

              doneChapters += result.receipts.filter((receipt) => receipt.status === 'done').length;
              // 只有空正文才算「跳过」；解析失败/超时留在剩余里，下次续跑会重试
              skippedChapters += result.receipts.filter(
                (receipt) => receipt.status === 'skipped' && receipt.errorCode === 'E_ARCHIVE_EMPTY',
              ).length;
              // 本章已付的钱要先落账（档案照写），再停掉后续书——不然取消等于把已抽的也丢了
              if (result.aborted) {
                wasAborted = true;
                break;
              }
              if (result.outage !== null) {
                outageSeen = result.outage;
                break;
              }
            }

            if (outageSeen !== null) {
              // 抛出去：executeTask 把任务落 failed + 真实错误码，外层 catch 把运行落 failed。
              // 不抛就等于承认「跑完了」——那正是 194 章空转却显示 completed 的来路。
              throw Object.assign(
                new Error(
                  `模型服务连续 ${String(outageSeen.chapters.length)} 章不可用（${outageSeen.code}），已停止本批；` +
                    `这些章节没被记成跳过，服务恢复后续跑会重抽。`,
                ),
                { code: outageSeen.code },
              );
            }

            if (wasAborted) {
              // 取消不是「抽完了」：落 failed 并留错误码，`running` 会把续跑永久挡在 409 之外
              await store.finishExtractionRun(run.id, {
                status: 'failed',
                doneChapters,
                skippedChapters,
                errorCode: 'E_TASK_CANCELED',
              });
              return;
            }

            await store.finishExtractionRun(run.id, {
              status: 'completed',
              doneChapters,
              skippedChapters,
            });
          } catch (error) {
            await store
              .finishExtractionRun(run.id, {
                status: 'failed',
                doneChapters,
                skippedChapters,
                errorCode: errorCodeOf(error),
              })
              .catch(() => undefined);
            throw error;
          }
        }),
      );
      return {
        taskId: task.id,
        runId: run.id,
        totalChapters,
        batchChapters: plannedBatchSize,
        source,
        resumed: resume !== null,
        // 作者该知道上一轮那些待裁决提案已经不作数了（不然他回头去批旧证据）
        expiredProposals,
        // C6 增量：本轮复用旧档案的章数（0 = 非增量轮 / 全是新章）
        reusedChapters: incrementalReused.length,
      };
    },

    /**
     * 抽样快速建档（2026-11-06）：只读画像原料（书名 + ≤40 条章名 + 5 段节选），
     * **每本书一次模型调用**产出人物/关系/世界观草案，落成档案 + 待确认提案。
     *
     * 与逐章抽取的分工：
     * - 逐章：每章一次调用（本机 40–100 秒/章、单批上限 200 章），几小时级，证据齐全；
     * - 抽样：几分钟级，只有草案、没有逐章证据（`evidence` 清空、`confidence` 封顶 0.6），
     *   够作者先开写；要更完整再点「逐章精抽」，两边的档案按版本叠加、提案按名字合并。
     *
     * 不建 `archive_extraction_runs`：那张表的 `total_chapters/done_chapters` 是逐章口径，
     * 塞进「3 本书」会让「继续抽取」的剩余量算成 3 章。抽样只留任务（进度在任务中心看）。
     */
    async startQuickArchiveExtraction(workId) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const resolvedArchive = await gatewayFor('archive');
      if (resolvedArchive === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法建档', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling: archiveSamplingOfRoute } = resolvedArchive;
      await requireExfiltrationAck();

      const participating = await store.listParticipatingRefIds(workId);
      if (participating.length === 0) {
        throw new ApiError(
          409,
          'E_STATE_CONFLICT',
          '没有参与融合的已解析参考书，无法建档（在参考书面板开启参与）',
        );
      }
      // 每次最多 3 本。优先挑「还没有抽样档案」的书：否则连点两次只会重复抽前三本，
      // 第四本以后永远轮不到（作者会以为功能没生效）。
      const archived = new Set(
        (await store.listLatestArchives(workId))
          .map((item) => item.refId)
          .filter((refId): refId is string => refId !== null),
      );
      const ordered = [
        ...participating.filter((refId) => !archived.has(refId)),
        ...participating.filter((refId) => archived.has(refId)),
      ];
      const refIds = ordered.slice(0, QUICK_ARCHIVE_MAX_BOOKS);
      await prepareTask(workId, 'archive_quick_extract');
      const task = await repos.tasks.create({
        workId,
        type: 'archive_quick_extract',
        totalUnits: refIds.length,
        payload: {
          workId,
          mode: 'quick',
          refIds,
          skippedBooks: Math.max(0, participating.length - refIds.length),
        },
      });

      track(
        executeTask(task.id, null, async () => {
          const failures: string[] = [];
          let built = 0;
          for (const [index, refId] of refIds.entries()) {
            // 取消是「停花钱」：每本书开始前查一次库里的任务状态
            const current = await repos.tasks.getById(task.id).catch(() => null);
            if (current?.status === 'cancelled') return;

            const source = await store.getRefProfileSource(refId).catch(() => null);
            if (source === null) {
              failures.push(`${refId}：没有可用的画像原料`);
              continue;
            }
            const userContent = buildQuickArchiveUserPrompt(source);
            // P1-5：快抽提示词进版本库（库缺失回落常量）。
            const quickSystem = (
              await resolveTaskPrompt('T.archive_quick_extract', QUICK_ARCHIVE_SYSTEM_PROMPT)
            ).content;
            let extraction: ArchiveExtraction | null = null;
            let lastFailure = '';
            // 解析失败重问一次（与逐章抽取同口径）；超时/上游失败不重问，重问只会再等一轮
            for (let attempt = 0; attempt < 2 && extraction === null; attempt += 1) {
              try {
                const result = await callModel(
                  gateway,
                  {
                    messages: [
                      { role: 'system', content: quickSystem },
                      { role: 'user', content: userContent },
                    ],
                    temperature: 0.2,
                    maxTokens: QUICK_ARCHIVE_MAX_TOKENS,
                    ...(archiveSamplingOfRoute === undefined ? {} : { sampling: archiveSamplingOfRoute }),
                  },
                  taskModelHooks({
                    scene: 'archive_quick_extract',
                    workId,
                    taskId: task.id,
                    model: gateway.model,
                    repos,
                    logger,
                  }),
                );
                // chapterNo=0 只是占位：抽样没有章号，紧接着的 sampledExtraction 会把 evidence 清空
                const parsed = parseArchiveJson(result.text, 0);
                if (parsed.ok) extraction = sampledExtraction(parsed.value);
                else lastFailure = parsed.reason;
              } catch (error) {
                lastFailure = errorMessageOf(error);
              }
            }
            if (extraction === null) {
              failures.push(`${source.title}：${lastFailure}`);
              logger.warn('抽样建档失败（单本）', { workId, refId, reason: lastFailure });
              continue;
            }

            await store.createArchive(workId, {
              refId,
              sourceKind: 'reference',
              plotSummary: extraction.plotSummary,
              characters: extraction.characters.map((character) => ({
                name: character.name,
                aliases: character.aliases.length === 0 ? null : character.aliases,
                role: character.role,
                identity: character.identity,
                traits: character.traits,
                speech: character.speech,
                firstChapterNo: character.firstChapterNo,
                confidence: character.confidence,
                evidence: character.evidence,
              })),
              relations: extraction.relations.map((relation) => ({
                fromName: relation.fromName,
                relation: relation.relation,
                toName: relation.toName,
                confidence: relation.confidence,
                evidence: relation.evidence,
              })),
              world: extraction.world.map((item) => ({
                name: item.name,
                rule: item.rule,
                taboo: item.taboo,
                evidence: item.evidence,
              })),
              // 抽样不产文风：几条节选估不出句长/对话比例，硬算只会误导
              style: null,
            });

            // 新实体进「待确认」：审批后才写入设定圣经（与逐章抽取同一套提案口径）
            await store.createEntityProposals({
              workId,
              runId: null,
              refId,
              characters: extraction.characters.map((character) => ({
                name: character.name,
                payload: {
                  name: character.name,
                  aliases: character.aliases,
                  role: character.role,
                  identity: character.identity,
                  traits: character.traits,
                  speech: character.speech,
                  firstChapterNo: character.firstChapterNo,
                },
              })),
              world: extraction.world.map((item) => ({
                name: item.name,
                payload: { name: item.name, rule: item.rule, taboo: item.taboo },
              })),
            });

            built += 1;
            await requireExecutor()
              .query(
                `UPDATE tasks
                    SET done_units = LEAST(total_units, done_units + 1),
                        current_unit = $2, heartbeat_at = now(), updated_at = now()
                  WHERE id = $1`,
                [task.id, `book${String(index + 1)}`],
              )
              .catch(() => undefined);
          }
          if (built === 0) {
            throw new Error(`抽样建档全部失败：${failures.join('；')}`);
          }
          if (failures.length > 0) {
            logger.warn('抽样建档部分失败（其余已入库）', { workId, taskId: task.id, failures });
          }
        }),
      );

      return {
        taskId: task.id,
        mode: 'quick' as const,
        books: refIds.length,
        skippedBooks: Math.max(0, participating.length - refIds.length),
      };
    },

    async getLatestArchiveExtraction(workId) {
      const store = requireStore();
      const run = await store.getLatestExtractionRun(workId);
      if (run === null) return { run: null, source: null, remainingChapters: 0 };
      const detail = await store.getExtractionRun(run.id);
      const steps = detail?.steps ?? [];
      const source =
        run.source ??
        (steps.length === 0
          ? null
          : steps.every((step) => step.refId === null)
            ? ('own' as const)
            : ('reference' as const));
      // 用收据算剩余，而不是 run 的汇总计数：失败章在旧数据里可能被算进 skipped
      const terminal = steps.filter(
        (step) =>
          step.status === 'done' ||
          (step.status === 'skipped' && step.errorCode === 'E_ARCHIVE_EMPTY'),
      ).length;
      return {
        run: asRecord(run),
        source,
        remainingChapters: Math.max(0, run.totalChapters - terminal),
      };
    },

    async getExtractionRun(runId) {
      const run = await requireStore().getExtractionRun(runId);
      if (run === null) throw notFoundError(`抽取运行 ${runId} 不存在`);
      return {
        run: asRecord(run.run),
        steps: asRecords(run.steps),
      };
    },

    async listEntityProposals(workId) {
      const items = await requireStore().listEntityProposals(workId, 'pending');
      return { items: asRecords(items) };
    },

    async decideEntityProposal(id, decision, patch = {}) {
      const result = await requireStore().decideEntityProposal(id, decision, patch);
      return asRecord(result);
    },

    async decideEntityProposals(ids, decision) {
      const result = await requireStore().decideEntityProposals(ids, decision);
      return asRecord(result);
    },

    async getLatestArchive(workId, refId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const archive =
        refId === undefined
          ? await store.getLatestArchive(workId)
          : await store.getLatestArchive(workId, refId);
      if (archive === null) throw notFoundError(`作品 ${workId} 尚无档案`);
      return archive;
    },

    async getLatestOwnArchive(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const archive = await store.getLatestOwnArchive(workId);
      if (archive === null) throw notFoundError(`作品 ${workId} 尚无自有稿件档案`);
      return archive;
    },

    async listArchives(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const [archives, refs] = await Promise.all([
        store.listLatestArchives(workId),
        store.listRefs(workId),
      ]);
      const titleById = new Map(refs.map((ref) => [ref.id, ref.title]));
      return {
        items: archives.map((archive) => ({
          id: archive.id,
          refId: archive.refId,
          refTitle:
            archive.refId === null
              ? '（未按书归档）'
              : titleById.get(archive.refId) ?? '（本书已从参考书列表移除）',
          version: archive.version,
          status: archive.status,
          sourceKind: archive.sourceKind,
          updatedAt: archive.updatedAt,
          characters: archive.characters.length,
          world: archive.world.length,
          samples: Array.isArray(archive.style?.samples) ? archive.style.samples.length : 0,
        })),
      };
    },

    async saveArchiveVersion(workId, archiveId, rowVersion, input) {
      const store = requireStore();
      if (!Number.isInteger(rowVersion) || rowVersion < 0) {
        throw validationError('row_version 必传且必须是非负整数');
      }
      const archive = await store.getArchive(archiveId);
      if (archive === null || archive.workId !== workId) {
        throw notFoundError(`档案 ${archiveId} 不属于作品 ${workId}`);
      }
      return store.saveArchiveVersion(archiveId, rowVersion, input);
    },

    async getBible(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const bible = await store.getLatestBible(workId);
      if (bible === null) throw notFoundError(`作品 ${workId} 尚无设定圣经`);
      return bible;
    },

    async updateBibleEntity(workId, entity, entityId, patch) {
      if (!BIBLE_ENTITIES.includes(entity)) {
        throw validationError('entity 必须是 characters/world/timeline/foreshadows');
      }
      if (Object.keys(patch).length === 0) throw validationError('patch 不能为空');
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      return store.updateBibleEntity(workId, entity, entityId, patch);
    },

    async createBibleEntity(workId, entity, input) {
      if (!BIBLE_ENTITIES.includes(entity)) {
        throw validationError('entity 必须是 characters/world/timeline/foreshadows');
      }
      if (Object.keys(input).length === 0) throw validationError('条目内容不能为空');
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      return store.createBibleEntity(workId, entity, input);
    },

    async deleteBibleEntity(workId, entity, entityId) {
      if (!BIBLE_ENTITIES.includes(entity)) {
        throw validationError('entity 必须是 characters/world/timeline/foreshadows');
      }
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      return store.deleteBibleEntity(workId, entity, entityId);
    },

    async listOutlines(workId, level) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const items = await store.listOutlines(workId, level);
      return { items };
    },

    async createOutline(workId, input) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      if (!['L0', 'L1', 'L2'].includes(input.level)) {
        throw validationError('level 必须是 L0/L1/L2');
      }
      if (input.payload !== undefined || input.chapters !== undefined) {
        const outline = await store.createOutline({
          workId,
          level: input.level,
          ...(input.baseOn === undefined ? {} : { parentId: input.baseOn }),
          payload: input.payload ?? null,
          ...(input.chapters === undefined ? {} : { chapters: input.chapters }),
        });
        return { outlineId: outline.id, taskId: null };
      }
      const resolvedOutline = await gatewayFor('outline');
      if (resolvedOutline === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法生成大纲', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling } = resolvedOutline;
      await prepareTask(workId, 'outline_generate');
      const task = await repos.tasks.create({
        workId,
        type: 'outline_generate',
        totalUnits: 1,
        payload: { level: input.level, baseOn: input.baseOn ?? null },
      });
      track(
        executeTask(task.id, null, async () => {
          const template = await resolveOutlineTemplate(workId);
          const systemContent = renderTemplate(
            template,
            { workTitle: work.title, level: input.level, previousHook: '（暂无，按开篇处理）' },
            { strict: false },
          );
          // 本机小模型 JSON 输出易被截断（llama n_predict 上限），解析失败重试一次再放弃。
          let parsed: Record<string, unknown> | null = null;
          let outlineParseError: unknown = null;
          for (let attemptNo = 0; attemptNo < 2; attemptNo += 1) {
            try {
              const result = await gateway.streamChat({
                messages: [
                  { role: 'system', content: systemContent },
                  {
                    role: 'user',
                    content: `作品：${work.title}；层级：${input.level}；父大纲：${input.baseOn ?? '自动取已确认上级'}`,
                  },
                ],
                temperature: 0.4,
                maxTokens: 8_192,
                sampling,
              });
              parsed = parseJsonObject(result.text);
              outlineParseError = null;
              break;
            } catch (error) {
              outlineParseError = error;
            }
          }
          if (parsed === null) {
            throw new ApiError(422, 'E_JSON_TRUNCATED', '生成大纲：模型输出的 JSON 不完整，请重试或更换模型', {
              cause: outlineParseError instanceof Error ? outlineParseError.message : String(outlineParseError),
            });
          }
          const payload =
            typeof parsed.payload === 'object' && parsed.payload !== null && !Array.isArray(parsed.payload)
              ? (parsed.payload as Record<string, unknown>)
              : null;
          const chapters = Array.isArray(parsed.chapters)
            ? parsed.chapters
                .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
                .map((item): OutlineChapterInput => ({
                  chapterNo: Number(item.chapterNo),
                  ...(typeof item.title === 'string' ? { title: item.title } : {}),
                  ...(item.events === undefined ? {} : { events: item.events }),
                  ...(typeof item.hook === 'string' ? { hook: item.hook } : {}),
                  ...(typeof item.infoGain === 'string' ? { infoGain: item.infoGain } : {}),
                  ...(typeof item.function === 'string' ? { function: item.function } : {}),
                  // 与大纲候选同一口径：目标字数缺失或越界一律回落项目统一值。
                  wordTarget: normalizeChapterWordTarget(item.wordTarget),
                }))
            : [];
          // 本项目只做中文写作：整份英文大纲不入库（提示词已要求中文，这里是确定性兜底）。
          if (isEnglishOnlyOutlineOutput(payload, chapters)) {
            throw validationError('模型返回英文大纲，本项目只做中文写作；已拒绝入库，可重试或把创作提示词写成中文');
          }
          await store.createOutline({
            workId,
            level: input.level,
            ...(input.baseOn === undefined ? {} : { parentId: input.baseOn }),
            payload,
            chapters,
          });
        }),
      );
      return { outlineId: null, taskId: task.id };
    },

    async getOutline(id, input) {
      const store = requireStore();
      const outline = await store.getOutline(id, input);
      if (outline === null) throw notFoundError(`大纲 ${id} 不存在`);
      return outline;
    },

    async updateOutline(id, input) {
      const store = requireStore();
      const outline = await store.getOutline(id);
      if (outline === null) throw notFoundError(`大纲 ${id} 不存在`);
      if (input.payload === undefined && input.chapters === undefined) {
        throw validationError('payload 与 chapters 至少提供一个');
      }
      return store.updateOutline(id, input);
    },

    async confirmOutline(id) {
      const store = requireStore();
      const outline = await store.getOutline(id);
      if (outline === null) throw notFoundError(`大纲 ${id} 不存在`);
      if (outline.level === 'L0') {
        const missing = L0_REQUIRED_FIELDS.filter((key) => {
          const value = outline.payload?.[key];
          return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
        });
        if (missing.length > 0) {
          throw validationError(`L0 十字段不完整，缺少：${missing.join(', ')}`, { missing });
        }
      }
      const confirmed = await store.confirmOutline(id);
      if (confirmed.level !== 'L2') return confirmed;
      // 三件后果（级联标脏/改绑 → 物化 → 状态推进）统一在 confirmL2Effects：
      // 补缺微调造新版本时走同一条链路，避免「章纲改了、章节绑定没跟上」。
      const effects = await confirmL2Effects(confirmed);
      return { ...confirmed, ...effects };
    },

    async materializeChapters(workId) {
      const store = requireStore();
      const outline = await store.getLatestConfirmedOutline(workId, 'L2');
      if (outline === null) {
        throw new ApiError(409, 'E_STATE_CONFLICT', '还没有已确认的 L2 章纲，无法按章纲建章');
      }
      return store.materializeChaptersFromOutline(outline.id);
    },

    async fillOutlineGaps(workId, options) {
      return fillOutlineGaps(workId, options);
    },

    async regenerateOutline(id) {
      const store = requireStore();
      const outline = await store.getOutline(id);
      if (outline === null) throw notFoundError(`大纲 ${id} 不存在`);
      const regenerated = await store.regenerateOutline(id);
      return { outlineId: regenerated.id, version: regenerated.version };
    },

    async startOutlineCandidates(workId, input) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);

      const level = input.level ?? 'L0';
      if (!['L0', 'L1', 'L2'].includes(level)) throw validationError('level 必须是 L0/L1/L2');
      const count = Math.min(
        Math.max(Math.trunc(Number(input.count ?? 3)), OUTLINE_CANDIDATE_COUNT_MIN),
        OUTLINE_CANDIDATE_COUNT_MAX,
      );
      const prompt = normalizeOutlinePrompt(input.prompt);
      if (prompt === '') throw validationError('prompt 不能为空（先写创作提示词再生成）');

      const requestedRefIds = await resolveRequestedRefIds(workId, input.refIds);

      let parent: OutlineDetailRecord | null = null;
      if (level !== 'L0') {
        const parentLevel = level === 'L1' ? 'L0' : 'L1';
        const parentRecord =
          input.baseOn === undefined || input.baseOn === null || input.baseOn === ''
            ? await store.getLatestConfirmedOutline(workId, parentLevel)
            : await store.getOutline(input.baseOn);
        if (
          parentRecord === null ||
          parentRecord.workId !== workId ||
          parentRecord.level !== parentLevel ||
          parentRecord.status !== 'confirmed'
        ) {
          throw new ApiError(409, 'E_STATE_CONFLICT', `生成 ${level} 前需先确认 ${parentLevel}`);
        }
        parent = await store.getOutline(parentRecord.id);
      }

      const resolvedCandidates = await gatewayFor('outline');
      if (resolvedCandidates === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法生成大纲候选', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling } = resolvedCandidates;
      await requireExfiltrationAck();

      const template = await resolveOutlineCandidateTemplate(workId);
      await prepareTask(workId, 'outline_candidates_generate');
      const batch = await store.createOutlineCandidateBatch({
        workId,
        level,
        parentOutlineId: parent?.id ?? null,
        prompt,
        source: {
          count,
          level,
          refIds: requestedRefIds,
          parentOutlineId: parent?.id ?? null,
          templateKey: 'L4.outline_candidates',
          templateVersionId: template.versionId,
        },
      });
      const task = await repos.tasks.create({
        workId,
        type: 'outline_candidates_generate',
        totalUnits: 1,
        payload: {
          batchId: batch.id,
          level,
          count,
          refIds: requestedRefIds,
          parentOutlineId: parent?.id ?? null,
        },
      });
      // 双向指认：任务用 `payload.batchId` 找批次，批次用 `task_id` 让前端切页/刷新后能接回进度。
      await store.updateOutlineCandidateBatch(batch.id, { taskId: task.id });

      track(
        executeTask(task.id, null, async () => {
          const context = await buildOutlineCandidateContext({
            workId,
            level,
            prompt,
            refIds: requestedRefIds,
            parent,
            work,
          });
          const angles = pickOutlineAngles(count);
          const candidates: OutlineCandidate[] = [];
          const failures: string[] = [];
          const seriesWarnings: string[] = [];
          for (const [index, angle] of angles.entries()) {
            const baseTemperature = Math.min(0.6 + index * 0.08, 0.9);
            const templateVars = {
              workTitle: work.title,
              level,
              candidateNo: index + 1,
              candidateCount: angles.length,
              angle: angle.label,
              angleDirective: angle.directive,
              userBrief: prompt,
              referenceDigest: context.referenceDigest,
              referenceExcerpts: context.referenceExcerpts,
              parentOutline: context.parentOutline,
              chapterCount: context.chapterCount,
            };
            const systemContent = renderOutlineSystem(template.content, templateVars, context);
            const hooks = taskModelHooks({
              scene: 'outline_candidates_generate',
              workId,
              taskId: task.id,
              model: gateway.model,
              repos,
              logger,
            });
            try {
              // L2 = 全书章纲：按批生成（每批 20 章），一批一章表，合起来是整本书。
              // 之前截成前 30 章 → 后面的章节没计划，节奏必然和 L1 卷纲脱节。
              const generated =
                level === 'L2'
                  ? await generateL2Series({
                      gateway,
                      ...(sampling === undefined ? {} : { sampling }),
                      templateContent: template.content,
                      vars: templateVars,
                      baseContext: context,
                      startNo: context.minChapterNo,
                      totalChapters: context.totalChapters ?? context.chapterCount,
                      volumes: volumesOf(parent?.payload ?? null),
                      callHooks: hooks,
                      isCancelled: hooks.isCancelled,
                      temperatureForAttempt: (attempt) =>
                        attempt === 0 ? baseTemperature : Math.max(0.3, baseTemperature - 0.2),
                      onBatch: async (batch) => {
                        // 分批进度直接写任务：任务中心显示 3/10 批，而不是一直 0/1
                        await requireExecutor()
                          .query(
                            `UPDATE tasks
                                SET total_units = $2, done_units = $3, current_unit = $4,
                                    heartbeat_at = now(), updated_at = now()
                              WHERE id = $1`,
                            [task.id, batch.batchCount, batch.batchNo, `ch${String(batch.startNo)}`],
                          )
                          .catch(() => undefined);
                      },
                      userIntro: (batch, previousHook) => {
                        const endNo = batch.startNo + batch.count - 1;
                        return (
                          `请生成第 ${String(batch.batchNo)}/${String(batch.batchCount)} 批章纲：全书第 ${String(batch.startNo)}–${String(endNo)} 章（共 ${String(batch.count)} 章，策略：${angle.label}）。` +
                          (previousHook === null || previousHook === ''
                            ? ''
                            : `上一批最后一章的 hook 是「${previousHook}」，本批开头要自然接上，不要重复上一批内容。`) +
                          '只输出 JSON。'
                        );
                      },
                    })
                  : await generateOutline({
                      gateway,
                      ...(sampling === undefined ? {} : { sampling }),
                      level,
                      context,
                      systemContent,
                      maxTokensCeiling: 32_000,
                      // 候选不填 minL2Chapters：L2 允许一份只写单章的候选，与改动前口径一致
                      temperatureForAttempt: (attempt) =>
                        attempt === 0 ? baseTemperature : Math.max(0.3, baseTemperature - 0.2),
                      ...hooks,
                      userContentForAttempt: (attempt, lastFailure) =>
                        attempt === 0
                          ? `请生成第 ${String(index + 1)}/${String(angles.length)} 个候选（${angle.label}）。只输出 JSON。`
                          : `上一次输出不合格（${lastFailure}）。请重新生成第 ${String(index + 1)}/${String(
                              angles.length,
                            )} 个候选（${angle.label}）：只输出一个 JSON 对象，所有字符串值必须用双引号包住；` +
                            levelShapeHint(level) +
                            (missingFieldsHint(lastFailure) === ''
                              ? ''
                              : `上一次缺少的字段是 ${missingFieldsHint(lastFailure)}，这次必须逐个写出来；`) +
                            '不要解释、不要 Markdown 围栏。',
                    });
              candidates.push({
                ordinal: candidates.length + 1,
                angle: angle.label,
                angleDirective: angle.directive,
                payload: generated.payload,
                // 只有 L2 有章表：模型爱在 L0/L1 顺手写十几章，白烧预算，采用后还会污染大纲草稿
                chapters: level === 'L2' ? generated.chapters : [],
              });
              if (level === 'L2') seriesWarnings.push(...generated.warnings);
              // 每成功一份就落库：整批中途失败或用户刷新页面，已经挣到的候选不会一起丢
              await store.updateOutlineCandidateBatch(batch.id, { candidates });
            } catch (error) {
              failures.push(`${angle.label}：${errorMessageOf(error)}`);
            }
          }
          if (candidates.length === 0) {
            throw new Error(`候选生成全部失败：${failures.join('；')}`);
          }
          // C5：候选多样性闸门（纯统计，不调模型、不花预算）。
          // 相似的两案照常入库给作者选——闸门是「看见」不是「封死」，但警告要跟批次走，
          // 不然作者在三个长得一样的候选里挑半天，还以为是角度指令没起作用。
          const diversity = outlineCandidateDiversity(candidates);
          if (diversity.warnings.length > 0) seriesWarnings.push(...diversity.warnings);
          await store.updateOutlineCandidateBatch(batch.id, {
            candidates,
            source: {
              ...batch.source,
              generated: candidates.length,
              failures,
              ...(seriesWarnings.length === 0 ? {} : { warnings: [...new Set(seriesWarnings)] }),
              ...(diversity.pairs.length === 0 ? {} : { diversity }),
              archiveIds: context.archiveIds,
              passageRefIds: context.passageRefIds,
              chapterCount: context.chapterCount,
            },
          });
          await store.expireOutlineCandidateBatches(workId, level, batch.id);
        }),
      );
      return { batchId: batch.id, taskId: task.id };
    },

    async listOutlineCandidates(workId, input) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      if (input.batchId !== undefined) {
        const batch = await store.getOutlineCandidateBatch(input.batchId);
        if (batch === null || batch.workId !== workId) {
          throw notFoundError(`候选批次 ${input.batchId} 不存在`);
        }
        return { batch };
      }
      const level = input.level ?? 'L0';
      if (!['L0', 'L1', 'L2'].includes(level)) throw validationError('level 必须是 L0/L1/L2');
      return { batch: await store.getLatestOutlineCandidateBatch(workId, level) };
    },

    async selectOutlineCandidate(batchId, ordinal) {
      const store = requireStore();
      if (!Number.isInteger(ordinal) || ordinal <= 0) {
        throw validationError('ordinal 必须是正整数');
      }
      return store.selectOutlineCandidate(batchId, ordinal);
    },

    async startOutlineRefinement(outlineId, input) {
      const store = requireStore();
      const repos = requireRepos();
      const base = await store.getOutline(outlineId, { chapterLimit: 500 });
      if (base === null) throw notFoundError(`大纲 ${outlineId} 不存在`);
      if (base.status !== 'draft' && base.status !== 'confirmed') {
        throw new ApiError(409, 'E_STATE_CONFLICT', `大纲 ${outlineId} 已失效（${base.status}），不能修订`);
      }
      const work = await store.getWork(base.workId);
      if (work === null) throw notFoundError(`作品 ${base.workId} 不存在`);

      const mode = input.mode ?? 'elaborate';
      if (!['complete', 'revise', 'elaborate'].includes(mode)) {
        throw validationError('mode 必须是 complete/revise/elaborate');
      }
      const feedback = normalizeOutlinePrompt(input.feedback);
      if (mode !== 'complete' && feedback === '') {
        throw validationError('反馈不能为空（只补全模式可留空）');
      }
      const refIds = await resolveRequestedRefIds(base.workId, input.refIds);
      const parent = base.parentId === null ? null : await store.getOutline(base.parentId);
      if (base.level !== 'L0' && parent === null) {
        throw new ApiError(409, 'E_STATE_CONFLICT', `${base.level} 缺少上级大纲，无法修订`);
      }

      const resolvedRefine = await gatewayFor('outline');
      if (resolvedRefine === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法修订大纲', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling } = resolvedRefine;
      await requireExfiltrationAck();

      const template = await resolveOutlineRefineTemplate(base.workId);
      const modeLabel = OUTLINE_REFINE_MODE_LABELS[mode];
      const modeDirective = OUTLINE_REFINE_MODE_DIRECTIVES[mode];
      /**
       * 修订的基线是「当前大纲全文」：全书 L2（200 章上下）会超出单次上下文，
       * 截断后的基线再被模型整份返回，采用时就会把后半本书的章纲一起丢掉。
       *
       * L2 超限时改走**分批**（S-05）：按 20 章切、不跨卷界，每批只把本批章纲当基线、
       * 只接受本批区间内的章，最后合并成**一个**候选——「按建议修改」仍然只产生一个新版本。
       * L0/L1 超限、或 L2 切完只剩一批仍超限时才明确拒绝：那两种情况切批没有意义。
       */
      const currentOutlineText = buildCurrentOutlineText(
        base,
        base.level === 'L2' ? OUTLINE_REFINE_L2_MAX_CHARS : 12_000,
      );
      const overflows = currentOutlineText.endsWith('…');
      const plannedVolumes = volumesOf(parent?.payload ?? null);
      const batchPlan =
        overflows && base.level === 'L2'
          ? planRefineBatches({ chapters: base.chapters, volumeRanges: plannedVolumes })
          : [];
      /** 只有真的切成了多批才值得分批：单批仍超限说明单章章纲本身写得太长。 */
      const batched = batchPlan.length > 1;
      if (overflows && !batched) {
        throw new ApiError(
          409,
          'E_OUTLINE_TOO_LARGE',
          `章纲共 ${String(base.chapters.length)} 章，超出单次修订的上下文预算：整本修订会把后半部分丢掉。` +
            (base.level === 'L2' ? '（按 20 章切批后单批仍超出，说明单章章纲本身写得过长。）' : '') +
            '请先按卷拆成小纲分别修订，或直接在大纲页逐章编辑。',
        );
      }
      const batchSpans = batchPlan.map((item) => ({ startNo: item.startNo, endNo: item.endNo }));
      await prepareTask(base.workId, 'outline_refine_generate');
      const batch = await store.createOutlineCandidateBatch({
        workId: base.workId,
        level: base.level,
        kind: 'refine',
        parentOutlineId: base.parentId,
        baseOutlineId: base.id,
        prompt: feedback === '' ? modeLabel : feedback,
        source: {
          mode,
          modeLabel,
          modeDirective,
          refIds,
          baseOutlineId: base.id,
          baseVersion: base.version,
          baseLevel: base.level,
          templateKey: 'L4.outline_refine',
          templateVersionId: template.versionId,
          // 分批信息先落库：任务列表/候选卡片要能显示「本次将改第 1–20、21–40… 章」
          batched,
          ...(batched ? { batches: batchSpans } : {}),
        },
      });
      const task = await repos.tasks.create({
        workId: base.workId,
        type: 'outline_refine_generate',
        totalUnits: batched ? batchPlan.length : 1,
        payload: {
          batchId: batch.id,
          outlineId: base.id,
          mode,
          refIds,
          ...(batched ? { batched, batches: batchSpans } : {}),
        },
      });
      await store.updateOutlineCandidateBatch(batch.id, { taskId: task.id });

      track(
        executeTask(task.id, null, async () => {
          // 修订的章号区间取基线本身（1–10 就还是 1–10），不能按 L1 规划的 30 章算——
          // 否则范围块会告诉模型「本批 1–30」，它顺手就扩写出 20 章新内容。
          const baseSpan =
            base.level === 'L2' && base.chapters.length > 0
              ? {
                  startNo: Math.min(...base.chapters.map((item) => item.chapterNo)),
                  count: base.chapters.length,
                }
              : undefined;
          const context = await buildOutlineCandidateContext({
            workId: base.workId,
            level: base.level,
            prompt: feedback === '' ? modeLabel : feedback,
            refIds,
            parent,
            work,
            ...(baseSpan === undefined ? {} : { chapterSpan: baseSpan }),
          });
          /**
           * 一次修订调用。三条大纲链共用同一执行内核（outline-job）：重试纪律、JSON 口径、
           * 校验与截断判定只有一份；分批时每批都走这里，只换基线文本、范围块与「本轮只改哪一段」。
           */
          const refineOnce = async (
            baseline: string,
            scoped: OutlineContextParts,
            scopeNote: string,
            forbidFinale?: boolean,
          ): Promise<GeneratedOutline> => {
            const systemContent = renderOutlineSystem(
              template.content,
              {
                workTitle: work.title,
                level: base.level,
                mode: modeLabel,
                modeDirective,
                feedback: feedback === '' ? '（无具体建议，按模式补全缺失字段）' : feedback,
                currentOutline: baseline,
                referenceDigest: scoped.referenceDigest,
                referenceExcerpts: scoped.referenceExcerpts,
                parentOutline: scoped.parentOutline,
              },
              scoped,
            );
            return generateOutline({
              gateway,
              ...(sampling === undefined ? {} : { sampling }),
              level: base.level,
              context: scoped,
              systemContent,
              maxTokensCeiling: 32_000,
              minL2Chapters: 1,
              ...(forbidFinale === undefined ? {} : { forbidFinale }),
              ...taskModelHooks({
                scene: 'outline_refine_generate',
                workId: base.workId,
                taskId: task.id,
                model: gateway.model,
                repos,
                logger,
              }),
              userContentForAttempt: (attempt, lastFailure) =>
                attempt === 0
                  ? `请按「${modeLabel}」输出完整修订稿。${scopeNote}只输出 JSON。`
                  : `上一次输出不合格（${lastFailure}）。请按「${modeLabel}」重新输出完整修订稿` +
                    (scopeNote === '' ? '' : `（${scopeNote.replace(/。$/u, '')}）`) +
                    '：只输出一个 JSON 对象，所有字符串值必须用双引号包住；' +
                    (missingFieldsHint(lastFailure) === ''
                      ? ''
                      : `上一次缺少的字段是 ${missingFieldsHint(lastFailure)}，这次必须逐个写出来；`) +
                    '不要解释、不要 Markdown 围栏。',
            });
          };

          if (!batched) {
            const generated = await refineOnce(currentOutlineText, context, '');
            const candidate: OutlineCandidate = {
              ordinal: 1,
              angle: modeLabel,
              angleDirective: modeDirective,
              payload: generated.payload,
              chapters: generated.chapters,
            };
            await store.updateOutlineCandidateBatch(batch.id, {
              candidates: [candidate],
              source: {
                ...batch.source,
                warnings: generated.warnings,
                archiveIds: context.archiveIds,
                passageRefIds: context.passageRefIds,
              },
            });
            return;
          }

          /**
           * 分批改纲（S-05）：串行逐批调用，回来只收本批区间内的章。
           *
           * 上下文只构建一次（参考书摘要/召回、续写块都是全书级的，逐批重算既慢又可能抖），
           * 每批只换两样东西：基线（本批章纲）与末尾的范围硬约束块。
           */
          const updates: RefineBatchUpdate[] = [];
          const warnings: string[] = [];
          for (const [index, plan] of batchPlan.entries()) {
            const count = plan.endNo - plan.startNo + 1;
            const volumeInfo = volumeForBatch(plannedVolumes, plan.startNo, plan.endNo);
            const scoped: OutlineContextParts = {
              ...context,
              rangeBlock: buildOutlineRangeBlock({
                level: base.level,
                startNo: plan.startNo,
                count,
                totalChapters: context.totalChapters,
                lengthTarget: context.lengthTarget,
                ...(volumeInfo === null
                  ? {}
                  : { volume: volumeInfo.volume, crossesInto: volumeInfo.crossesInto }),
              }),
            };
            const baseline = JSON.stringify({
              level: base.level,
              payload: base.payload,
              chapterRange: { from: plan.startNo, to: plan.endNo },
              chapters: outlineChaptersForPrompt(plan.chapters),
            });
            const total = context.totalChapters ?? null;
            const generated = await refineOnce(
              baseline,
              scoped,
              `本轮只修订第 ${String(plan.startNo)}–${String(plan.endNo)} 章（共 ${String(count)} 章）：只输出这一段的章纲，不要输出其他章，也不要改动章号。`,
              // forbidFinaleOf 按「起点 + 章数」算末尾，而分批的起点仍是全书起点，
              // 不显式指定就会让每一批都以为自己是全书末尾、于是每批都想写大结局
              total === null || total <= 0 ? true : plan.endNo < total,
            );
            updates.push({ startNo: plan.startNo, endNo: plan.endNo, chapters: generated.chapters });
            warnings.push(
              ...generated.warnings.map(
                (item) => `第 ${String(plan.startNo)}–${String(plan.endNo)} 章：${item}`,
              ),
            );
            // 进度按批推进：600 章 = 30 批，作者能看到「第 7/30 批」
            await requireExecutor()
              .query(
                `UPDATE tasks
                    SET total_units = $2, done_units = $3, current_unit = $4,
                        heartbeat_at = now(), updated_at = now()
                  WHERE id = $1`,
                [task.id, batchPlan.length, index + 1, `ch${String(plan.endNo)}`],
              )
              .catch(() => undefined);
          }
          /**
           * 合并成**一个**候选：越界章不采（模型顺手扩写下一批）、缺章记 warning、
           * 未涉及的章保留原对象——所以「采用一次只产生一个新版本」仍然成立。
           * payload 用基线那份：L2 的 payload 描述整本书的分卷与篇幅，单批看不到全局，
           * 让模型的局部输出覆盖它等于用 20 章的视野改全书结构。
           */
          const merged = mergeRefineResults(base.chapters, updates);
          const untouchedIdentical = untouchedChaptersIdentical(
            base.chapters,
            merged.chapters,
            merged.touched,
          );
          await store.updateOutlineCandidateBatch(batch.id, {
            candidates: [
              {
                ordinal: 1,
                angle: modeLabel,
                angleDirective: modeDirective,
                payload: base.payload,
                chapters: [...merged.chapters],
              },
            ],
            source: {
              ...batch.source,
              warnings: [...warnings, ...merged.problems],
              archiveIds: context.archiveIds,
              passageRefIds: context.passageRefIds,
              batched: true,
              batches: merged.touched,
              payloadFrom: 'base',
              untouchedIdentical,
            },
          });
        }),
      );
      return {
        batchId: batch.id,
        taskId: task.id,
        ...(batched ? { batches: batchSpans } : {}),
      };
    },

    async listOutlineRefinements(outlineId) {
      const store = requireStore();
      const outline = await store.getOutline(outlineId);
      if (outline === null) throw notFoundError(`大纲 ${outlineId} 不存在`);
      return { batch: await store.getLatestOutlineRefinement(outlineId) };
    },

    async startOutlineExpansion(outlineId, input) {
      const store = requireStore();
      const repos = requireRepos();
      const source = await store.getOutline(outlineId, { chapterLimit: 500 });
      if (source === null) throw notFoundError(`大纲 ${outlineId} 不存在`);
      if (source.status !== 'confirmed') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '展开到下一级前需先确认当前大纲');
      }
      const targetLevel = source.level === 'L0' ? 'L1' : source.level === 'L1' ? 'L2' : null;
      if (targetLevel === null) throw validationError('L2 没有下一级可展开');
      const work = await store.getWork(source.workId);
      if (work === null) throw notFoundError(`作品 ${source.workId} 不存在`);

      const feedback = normalizeOutlinePrompt(input.feedback);
      const refIds = await resolveRequestedRefIds(source.workId, input.refIds);
      const resolvedExpand = await gatewayFor('outline');
      if (resolvedExpand === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法展开大纲', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling } = resolvedExpand;
      await requireExfiltrationAck();

      const template = await resolveOutlineExpandTemplate(source.workId);
      const targetLabel = targetLevel === 'L1' ? 'L1 卷纲' : 'L2 章纲';
      await prepareTask(source.workId, 'outline_expand_generate');
      const batch = await store.createOutlineCandidateBatch({
        workId: source.workId,
        level: targetLevel,
        kind: 'expand',
        parentOutlineId: source.id,
        baseOutlineId: source.id,
        prompt: feedback === '' ? '按上级大纲展开' : feedback,
        source: {
          sourceLevel: source.level,
          sourceVersion: source.version,
          targetLevel,
          feedback,
          refIds,
          templateKey: 'L4.outline_expand',
          templateVersionId: template.versionId,
        },
      });
      const task = await repos.tasks.create({
        workId: source.workId,
        type: 'outline_expand_generate',
        totalUnits: 1,
        payload: { batchId: batch.id, outlineId: source.id, targetLevel, refIds },
      });
      await store.updateOutlineCandidateBatch(batch.id, { taskId: task.id });

      track(
        executeTask(task.id, null, async () => {
          const context = await buildOutlineCandidateContext({
            workId: source.workId,
            level: targetLevel,
            prompt: feedback === '' ? '按上级大纲展开' : feedback,
            refIds,
            parent: source,
            work,
          });
          const templateVars = {
            workTitle: work.title,
            sourceLevel: source.level,
            targetLevel,
            feedback: feedback === '' ? '（无补充建议，按上级大纲自然展开）' : feedback,
            sourceOutline: buildCurrentOutlineText(source),
            referenceDigest: context.referenceDigest,
            referenceExcerpts: context.referenceExcerpts,
            chapterCount: context.chapterCount,
          };
          const systemContent = renderOutlineSystem(template.content, templateVars, context);
          const hooks = taskModelHooks({
            scene: 'outline_expand_generate',
            workId: source.workId,
            taskId: task.id,
            model: gateway.model,
            repos,
            logger,
          });
          const generated =
            targetLevel === 'L2'
              ? await generateL2Series({
                  gateway,
                  ...(sampling === undefined ? {} : { sampling }),
                  templateContent: template.content,
                  vars: templateVars,
                  baseContext: context,
                  startNo: context.minChapterNo,
                  totalChapters: context.totalChapters ?? context.chapterCount,
                  volumes: volumesOf(source.payload ?? null),
                  callHooks: hooks,
                  isCancelled: hooks.isCancelled,
                  temperatureForAttempt: () => 0.5,
                  onBatch: async (batch) => {
                    await requireExecutor()
                      .query(
                        `UPDATE tasks
                            SET total_units = $2, done_units = $3, current_unit = $4,
                                heartbeat_at = now(), updated_at = now()
                          WHERE id = $1`,
                        [task.id, batch.batchCount, batch.batchNo, `ch${String(batch.startNo)}`],
                      )
                      .catch(() => undefined);
                  },
                  userIntro: (batch, previousHook) => {
                    const endNo = batch.startNo + batch.count - 1;
                    return (
                      `请把 ${source.level} 大纲展开为 ${targetLabel}：本批第 ${String(batch.batchNo)}/${String(batch.batchCount)} 批，全书第 ${String(batch.startNo)}–${String(endNo)} 章。` +
                      (previousHook === null || previousHook === ''
                        ? ''
                        : `上一批最后一章的 hook 是「${previousHook}」，本批开头要自然接上。`) +
                      '只输出 JSON。'
                    );
                  },
                })
              : await generateOutline({
                  gateway,
                  ...(sampling === undefined ? {} : { sampling }),
                  level: targetLevel,
                  context,
                  systemContent,
                  maxTokensCeiling: 32_000,
                  // 展开是「上一级一句话变成下面几章/几卷」，少于 3 条基本等于没展开
                  minL2Chapters: 3,
                  ...hooks,
                  temperatureForAttempt: () => 0.5,
                  userContentForAttempt: (attempt, lastFailure) =>
                    attempt === 0
                      ? `请把 ${source.level} 大纲展开为 ${targetLabel}。只输出 JSON。`
                      : `上一次输出不合格（${lastFailure}）。请把 ${source.level} 大纲展开为 ${targetLabel}：只输出一个 JSON 对象，所有字符串值必须用双引号包住；` +
                        (missingFieldsHint(lastFailure) === ''
                          ? ''
                          : `上一次缺少的字段是 ${missingFieldsHint(lastFailure)}，这次必须逐个写出来；`) +
                        '不要解释、不要 Markdown 围栏。',
                });
          const candidate: OutlineCandidate = {
            ordinal: 1,
            angle: `展开到 ${targetLabel}`,
            angleDirective: '按上级大纲与补充建议展开',
            payload: generated.payload,
            chapters: generated.chapters,
          };
          await store.updateOutlineCandidateBatch(batch.id, {
            candidates: [candidate],
            source: {
              ...batch.source,
              warnings: generated.warnings,
              archiveIds: context.archiveIds,
              passageRefIds: context.passageRefIds,
              chapterCount: context.chapterCount,
            },
          });
        }),
      );
      return { batchId: batch.id, taskId: task.id };
    },

    async listOutlineExpansions(outlineId) {
      const store = requireStore();
      const outline = await store.getOutline(outlineId);
      if (outline === null) throw notFoundError(`大纲 ${outlineId} 不存在`);
      return { batch: await store.getLatestOutlineExpansion(outlineId) };
    },

    async discardOutlineCandidate(batchId) {
      const store = requireStore();
      return store.discardOutlineCandidateBatch(batchId);
    },

    // ── 大纲查资料（FR-24 / ADR-25；接口 #77–#80） ────────────────────────
    async startResearch(workId, input) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      if (!(await researchEnabledOf(workId))) {
        throw new ApiError(409, 'E_RESEARCH_DISABLED', '本作品未开启「查资料辅助」，请先在大纲页或作品设置打开开关');
      }
      // EX-28：未配置（tavily 无 Key）点名拒绝，不假跑；无 Key 两档开箱即用。
      const { provider, apiKey } = await resolveResearchConfig();
      const running = await requireExecutor().query<{ id: string }>(
        `SELECT id FROM tasks WHERE work_id = $1 AND type = 'outline_research' AND status = 'running'`,
        [workId],
      );
      if (running.rows[0] !== undefined) {
        throw new ApiError(409, 'E_ACTIVE_TASK_EXISTS', '已有进行中的查资料任务，请等待完成或先取消', {
          taskId: running.rows[0].id,
        });
      }
      const resolved = await gatewayFor('research');
      if (resolved === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法派生查询与蒸馏简报', {
          actionUrl: '/settings/models',
        });
      }
      await requireExfiltrationAck();
      const handwritten = input.queries ?? [];
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
      await prepareTask(workId, 'outline_research');
      const parent = await store.getLatestConfirmedOutline(workId, 'L0');
      const batch = await store.createResearchBatch({ workId, provider, queries: [] });
      const task = await repos.tasks.create({
        workId,
        type: 'outline_research',
        totalUnits: 1,
        payload: { batchId: batch.id, provider },
      });
      // 双向指认：任务用 payload.batchId 找批次，批次用 task_id 让面板刷新后接回进度。
      await store.updateResearchBatch(batch.id, { taskId: task.id });

      track(
        executeTask(task.id, null, async () => {
          // 每个模型步现取网关：假模型模式下每次都是一条新剧本（派生/蒸馏各调一次）。
          const stepGateway = async () => {
            const step = await gatewayFor('research');
            if (step === null) {
              throw new ApiError(409, 'E_KEY_MISSING', '查资料模型不可用（未配置对话模型）', {
                actionUrl: '/settings/models',
              });
            }
            return step;
          };

          // ① 查询派生（模型步）：题材 + 需求 + 圣经标签名 → ≤4 条关键词查询。
          const derive = await stepGateway();
          const entities = await researchEntityNames(workId);
          const deriveResult = await callModel(
            derive.gateway,
            {
              messages: [
                { role: 'system', content: RESEARCH_QUERY_SYSTEM },
                { role: 'user', content: buildQueryDerivationUser({ genre: work.genre, prompt, entities }) },
              ],
              maxTokens: 512,
              temperature: 0.3,
              ...(derive.sampling === undefined ? {} : { sampling: derive.sampling }),
            },
            taskModelHooks({
              scene: 'research_query_derive',
              workId,
              taskId: task.id,
              model: derive.gateway.model,
              repos,
              logger,
              role: 'research',
            }),
          );
          const queries = mergeResearchQueries(parseResearchQueries(deriveResult.text), handwritten);
          if (queries.length === 0) {
            throw new Error('没有可用查询：模型未推导出查询且未手写查询词，请手写查询后重试');
          }
          const fingerprint = researchFingerprint({
            prompt,
            genre: work.genre,
            parentOutlineId: parent?.id ?? null,
            queries,
            provider,
          });
          await store.updateResearchBatch(batch.id, { queries, fingerprint });
          await setResearchProgress(task.id, queries.length, 0, null);

          // 复用：同指纹且已采纳 → 复制旧批的条目与裁决，不重复搜索/蒸馏烧钱。
          const reusable = await store.getAdoptedResearchBatchByFingerprint(workId, fingerprint);
          if (reusable !== null) {
            const oldItems = await store.listResearchItems(reusable.id);
            if (oldItems.length > 0) {
              await store.addResearchItems(
                batch.id,
                oldItems.map((item) => ({
                  idx: item.idx,
                  query: item.query,
                  title: item.title,
                  url: item.url,
                  snippet: item.snippet,
                })),
              );
              await store.decideResearchItems(
                batch.id,
                oldItems.map((item) => ({ idx: item.idx, kept: item.kept })),
              );
              await store.updateResearchBatch(batch.id, { brief: reusable.brief });
              await store.adoptResearchBatch(batch.id);
              await setResearchProgress(task.id, queries.length, queries.length, null);
              logger.info('查资料复用已采纳批（指纹相同，不重复搜索）', {
                workId,
                batchId: batch.id,
                reusedBatchId: reusable.id,
              });
              return;
            }
          }

          // ② 搜索（适配器步）：逐查询 ≤5 摘要；bing 失败/零结果用 baidu 兜底一次；
          // 单查询失败容忍，全失败落 EX-27；查询间隙查库状态实现协作式取消。
          const searcher = makeResearchSearcher(provider, apiKey);
          const fallback = provider === 'bing-html' ? makeResearchSearcher('baidu-html', '') : null;
          const collected: { readonly hit: ResearchSearchHit; readonly query: string }[] = [];
          const failures: string[] = [];
          for (const [index, query] of queries.entries()) {
            const current = await repos.tasks.getById(task.id).catch(() => null);
            if (current?.status === 'cancelled') return;
            const attempt = async (
              target: ResearchSearcher,
            ): Promise<{ readonly hits: readonly ResearchSearchHit[]; readonly failure: string | null }> => {
              try {
                return { hits: await target.search(query, RESEARCH_RESULTS_PER_QUERY), failure: null };
              } catch (error) {
                return { hits: [], failure: errorMessageOf(error) };
              }
            };
            let hits: readonly ResearchSearchHit[] = [];
            let reason = '零命中';
            const primary = await attempt(searcher);
            hits = primary.hits;
            if (primary.failure !== null) reason = primary.failure;
            if (hits.length === 0 && fallback !== null) {
              const backup = await attempt(fallback);
              if (backup.hits.length > 0) hits = backup.hits;
              else if (backup.failure !== null) reason = `${reason}；备用：${backup.failure}`;
            }
            if (hits.length === 0) failures.push(`「${query}」：${reason}`);
            else for (const hit of hits) collected.push({ hit, query });
            await setResearchProgress(task.id, queries.length, index + 1, query);
          }
          if (collected.length === 0) {
            throw new ApiError(
              502,
              'E_RESEARCH_UNAVAILABLE',
              `搜索服务不可达或全部查询失败：${failures.join('；') || '无命中'}`,
            );
          }
          const queryByUrl = new Map<string, string>();
          for (const row of collected) {
            if (!queryByUrl.has(row.hit.url)) queryByUrl.set(row.hit.url, row.query);
          }
          const items = dedupeByUrl(collected.map((row) => row.hit)).map((hit, idx) => ({
            idx,
            query: queryByUrl.get(hit.url) ?? '',
            title: hit.title,
            url: hit.url,
            snippet: hit.snippet,
          }));
          await store.addResearchItems(batch.id, items);

          // ③ 蒸馏（模型步）：结构化简报 + 引用校验，不合格重问一次（outline-job 重试纪律）。
          const distill = await stepGateway();
          const distillUser = buildDistillUser(items);
          const distillHooks = taskModelHooks({
            scene: 'research_distill',
            workId,
            taskId: task.id,
            model: distill.gateway.model,
            repos,
            logger,
            role: 'research',
          });
          let brief: ResearchBrief | null = null;
          let lastFailure = '';
          for (let attemptNo = 0; attemptNo < 2 && brief === null; attemptNo += 1) {
            const result = await callModel(
              distill.gateway,
              {
                messages: [
                  { role: 'system', content: RESEARCH_DISTILL_SYSTEM },
                  {
                    role: 'user',
                    content:
                      attemptNo === 0
                        ? distillUser
                        : `${distillUser}\n\n上一次输出不合格（${lastFailure}）。请重新蒸馏：sourceIdx 只能引用 0–${String(items.length - 1)}，每条 fact 至少引用一个。只输出 JSON。`,
                  },
                ],
                maxTokens: 4_096,
                temperature: 0.2,
                ...(distill.sampling === undefined ? {} : { sampling: distill.sampling }),
              },
              distillHooks,
            );
            const parsed = parseResearchBrief(result.text);
            if (parsed === null) {
              lastFailure = '输出不是合法 JSON 简报';
              continue;
            }
            const problem = validateBrief(parsed, items.length);
            if (problem !== null) {
              lastFailure = problem;
              continue;
            }
            brief = parsed;
          }
          if (brief === null) throw new Error(`简报蒸馏失败：${lastFailure}`);
          await store.updateResearchBatch(batch.id, { brief });
          // 新批落成：同作品其它未采纳批作废（失败则保留旧批，作者仍有上一份材料）。
          await store.expireResearchBatches(workId, batch.id);
          await setResearchProgress(task.id, queries.length, queries.length, null);
        }),
      );
      return { batchId: batch.id, taskId: task.id };
    },

    async getResearch(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const batch = await store.getLatestResearchBatch(workId);
      if (batch === null) return { batch: null };
      const items = await store.listResearchItems(batch.id);
      return {
        batch: {
          batchId: batch.id,
          status: batch.status,
          taskId: batch.taskId,
          provider: batch.provider,
          queries: batch.queries,
          fingerprint: batch.fingerprint,
          brief: batch.brief,
          adoptedAt: batch.adoptedAt,
          createdAt: batch.createdAt,
          items: items.map((item) => ({
            idx: item.idx,
            query: item.query,
            title: item.title,
            url: item.url,
            snippet: item.snippet,
            kept: item.kept,
          })),
        },
      };
    },

    async decideResearchItems(batchId, decisions) {
      const store = requireStore();
      const batch = await store.getResearchBatch(batchId);
      if (batch === null) throw notFoundError(`查资料批 ${batchId} 不存在`);
      if (batch.status !== 'pending') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '已采纳或已过期的批次不能裁决');
      }
      if (decisions.length === 0) throw validationError('decisions 不能为空');
      for (const decision of decisions) {
        if (!Number.isInteger(decision.idx) || decision.idx < 0 || typeof decision.kept !== 'boolean') {
          throw validationError('decisions 每项必须是 {idx: 非负整数, kept: 布尔值}');
        }
      }
      // 全有或全无在存储层事务里（任一 idx 不属于本批 → 整批 409 零副作用）。
      const items = await store.decideResearchItems(batchId, decisions);
      return { items: items.map((item) => ({ idx: item.idx, kept: item.kept })) };
    },

    async adoptResearch(batchId) {
      const store = requireStore();
      const batch = await store.getResearchBatch(batchId);
      if (batch === null) throw notFoundError(`查资料批 ${batchId} 不存在`);
      if (batch.status !== 'pending') {
        throw new ApiError(
          409,
          'E_STATE_CONFLICT',
          `这批简报已${batch.status === 'adopted' ? '采纳' : '失效'}，不能重复采纳`,
        );
      }
      if (batch.brief === null) {
        throw new ApiError(409, 'E_STATE_CONFLICT', '简报尚未蒸馏完成（任务可能仍在跑或已失败），不能采纳');
      }
      const items = await store.listResearchItems(batchId);
      const keptIdx = new Set(items.filter((item) => item.kept).map((item) => item.idx));
      // 只留仍有 kept 来源的 fact；contested 原样保留（渲染时显式标「有争议」）。
      const brief = buildBrief(batch.brief, keptIdx);
      await store.updateResearchBatch(batchId, { brief });
      const adopted = await store.adoptResearchBatch(batchId);
      return {
        batch: {
          batchId: adopted.id,
          status: adopted.status,
          brief: adopted.brief,
          adoptedAt: adopted.adoptedAt,
        },
      };
    },

    async getResearchProviders() {
      const store = requireStore();
      const rows = await store.listResearchProviders();
      const byProvider = new Map(rows.map((row) => [row.provider, row]));
      const selected = await selectedResearchProvider();
      return {
        selected,
        defaultProvider: RESEARCH_DEFAULT_PROVIDER,
        items: RESEARCH_PROVIDERS.map((provider) => {
          const row = byProvider.get(provider);
          return {
            provider,
            label: RESEARCH_PROVIDER_LABELS[provider],
            requiresKey: RESEARCH_PROVIDER_REQUIRES_KEY[provider],
            hasKey: row?.hasKey ?? false,
            keyLast4: row?.keyLast4 ?? null,
          };
        }),
      };
    },

    async saveResearchProvider(input) {
      const store = requireStore();
      const provider = parseResearchProvider(input.provider);
      const requiresKey = RESEARCH_PROVIDER_REQUIRES_KEY[provider];
      const key = requiresKey && typeof input.key === 'string' ? normalizeAsciiPunctuation(input.key.trim()) : '';
      if (requiresKey) {
        if (key === '') throw validationError('该提供商必须填写 Key');
        const keyProblem = inspectKeyShape(key);
        if (keyProblem !== null) throw validationError(keyProblem.message);
        if (key.length < 8) throw validationError('Key 长度过短');
        await requireVault().set(`research:${provider}`, key, provider);
      }
      // 表里只留 last4（明文在 KeyVault，ADR-13 同模型 Key 纪律）；无 Key 档恒为 null。
      const row = await store.upsertResearchProvider({ provider, keyLast4: key === '' ? null : key.slice(-4) });
      return { provider: row.provider, hasKey: row.hasKey, keyLast4: row.keyLast4 };
    },

    async testResearchProvider(input) {
      const provider = parseResearchProvider(input.provider);
      const inlineKey = typeof input.key === 'string' ? normalizeAsciiPunctuation(input.key.trim()) : '';
      let apiKey = inlineKey;
      if (apiKey === '' && RESEARCH_PROVIDER_REQUIRES_KEY[provider]) {
        apiKey = (await requireVault().get(`research:${provider}`)) ?? '';
      }
      if (RESEARCH_PROVIDER_REQUIRES_KEY[provider] && apiKey.trim() === '') {
        throw new ApiError(
          409,
          'E_RESEARCH_UNCONFIGURED',
          `「${RESEARCH_PROVIDER_LABELS[provider]}」需要 Key 才能连通测试`,
          { actionUrl: '/settings/research' },
        );
      }
      if (config.fakeModel) return { ok: true, provider, hits: 2, latencyMs: 8 };
      const startedAt = Date.now();
      try {
        const searcher = makeResearchSearcher(provider, apiKey);
        const hits = await searcher.search('长篇小说 创作 现实细节', 3);
        return { ok: true, provider, hits: hits.length, latencyMs: Date.now() - startedAt };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const message = errorMessageOf(error);
        if (code === 'E_KEY_INVALID') throw new ApiError(409, 'E_KEY_INVALID', message);
        if (code === 'E_MODEL_TIMEOUT') throw new ApiError(504, 'E_MODEL_TIMEOUT', message);
        throw new ApiError(502, 'E_RESEARCH_TEST_FAILED', `查资料连通性测试失败：${message}`);
      }
    },

    // ── 大纲核实（FR-24.1 二期；接口 #81–#83） ────────────────────────────
    async startVerification(workId) {
      const store = requireStore();
      const repos = requireRepos();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      if (!(await researchEnabledOf(workId))) {
        throw new ApiError(409, 'E_RESEARCH_DISABLED', '本作品未开启「查资料辅助」，核实模式随它一起开关');
      }
      const { provider, apiKey } = await resolveResearchConfig();
      // 核实基线是**已确认的章纲**：草稿里的设定作者还没认，拿它核实等于核对自己的草稿。
      const l2 = await store.getLatestConfirmedOutline(workId, 'L2');
      if (l2 === null) {
        throw new ApiError(409, 'E_STATE_CONFLICT', '核实基于已确认的章纲：请先确认 L2 章纲再核实', {
          nextAction: '确认 L2 章纲',
        });
      }
      const l2Detail = await store.getOutline(l2.id);
      if (l2Detail === null) {
        throw new ApiError(409, 'E_STATE_CONFLICT', '章纲详情读取失败，请稍后重试');
      }
      const running = await requireExecutor().query<{ id: string }>(
        `SELECT id FROM tasks WHERE work_id = $1 AND type = 'outline_verify' AND status = 'running'`,
        [workId],
      );
      if (running.rows[0] !== undefined) {
        throw new ApiError(409, 'E_ACTIVE_TASK_EXISTS', '已有进行中的核实任务，请等待完成或先取消', {
          taskId: running.rows[0].id,
        });
      }
      const resolved = await gatewayFor('research');
      if (resolved === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法抽取断言与判定', {
          actionUrl: '/settings/models',
        });
      }
      await requireExfiltrationAck();
      // 章纲文本：标题 + 事件 JSON 摘要（events 形状多样，字符串化后截断最稳）。
      const outlineText = l2Detail.chapters
        .map(
          (chapter) =>
            `第${String(chapter.chapterNo)}章 ${chapter.title ?? ''} ${JSON.stringify(chapter.events ?? '').slice(0, 240)}`,
        )
        .join('\n');
      await prepareTask(workId, 'outline_verify');
      const verification = await store.createVerification({ workId, provider, outlineId: l2.id });
      const task = await repos.tasks.create({
        workId,
        type: 'outline_verify',
        totalUnits: 1,
        payload: { verificationId: verification.id, provider },
      });
      await store.updateVerification(verification.id, { taskId: task.id });

      track(
        executeTask(task.id, null, async () => {
          const stepGateway = async () => {
            const step = await gatewayFor('research');
            if (step === null) {
              throw new ApiError(409, 'E_KEY_MISSING', '核实模型不可用（未配置对话模型）', {
                actionUrl: '/settings/models',
              });
            }
            return step;
          };

          // ① 抽断言（模型步）：章纲 → ≤12 条可核实现实断言；空结果重问一次。
          const extract = await stepGateway();
          const extractHooks = taskModelHooks({
            scene: 'verify_extract',
            workId,
            taskId: task.id,
            model: extract.gateway.model,
            repos,
            logger,
            role: 'research',
          });
          const extractUser = buildVerifyExtractUser(outlineText);
          let assertions = parseVerificationAssertions(
            (
              await callModel(
                extract.gateway,
                {
                  messages: [
                    { role: 'system', content: VERIFY_EXTRACT_SYSTEM },
                    { role: 'user', content: extractUser },
                  ],
                  maxTokens: 1_024,
                  temperature: 0.2,
                  ...(extract.sampling === undefined ? {} : { sampling: extract.sampling }),
                },
                extractHooks,
              )
            ).text,
          );
          if (assertions.length === 0) {
            assertions = parseVerificationAssertions(
              (
                await callModel(
                  extract.gateway,
                  {
                    messages: [
                      { role: 'system', content: VERIFY_EXTRACT_SYSTEM },
                      {
                        role: 'user',
                        content: `${extractUser}\n\n上一次没有抽出任何断言。如果章纲确实含写实细节（历史、地理、制度、职业流程），请抽取；确实全是架空设定就输出空数组 {"assertions":[]}。只输出 JSON。`,
                      },
                    ],
                    maxTokens: 1_024,
                    temperature: 0.2,
                    ...(extract.sampling === undefined ? {} : { sampling: extract.sampling }),
                  },
                  extractHooks,
                )
              ).text,
            );
          }
          await store.updateVerification(verification.id, { assertions });
          if (assertions.length === 0) {
            throw new Error('章纲里没有抽到可核实的现实断言（可能全部是架空设定，无需核实）');
          }

          // ② 搜索取证（适配器步）：断言文本即查询；bing 失败 baidu 兜底；间隙协作式取消。
          const searcher = makeResearchSearcher(provider, apiKey);
          const fallback = provider === 'bing-html' ? makeResearchSearcher('baidu-html', '') : null;
          const collected: { readonly hit: ResearchSearchHit; readonly query: string }[] = [];
          const failures: string[] = [];
          await setResearchProgress(task.id, assertions.length, 0, null);
          for (const [index, assertion] of assertions.entries()) {
            const current = await repos.tasks.getById(task.id).catch(() => null);
            if (current?.status === 'cancelled') return;
            const query = sanitizeQuery(assertion.text);
            const attempt = async (
              target: ResearchSearcher,
            ): Promise<{ readonly hits: readonly ResearchSearchHit[]; readonly failure: string | null }> => {
              try {
                return { hits: await target.search(query, RESEARCH_RESULTS_PER_QUERY), failure: null };
              } catch (error) {
                return { hits: [], failure: errorMessageOf(error) };
              }
            };
            let hits: readonly ResearchSearchHit[] = [];
            let reason = '零命中';
            const primary = await attempt(searcher);
            hits = primary.hits;
            if (primary.failure !== null) reason = primary.failure;
            if (hits.length === 0 && fallback !== null) {
              const backup = await attempt(fallback);
              if (backup.hits.length > 0) hits = backup.hits;
              else if (backup.failure !== null) reason = `${reason}；备用：${backup.failure}`;
            }
            if (hits.length === 0) failures.push(`「${query}」：${reason}`);
            else for (const hit of hits) collected.push({ hit, query });
            await setResearchProgress(task.id, assertions.length, index + 1, query);
          }
          if (collected.length === 0) {
            throw new ApiError(
              502,
              'E_RESEARCH_UNAVAILABLE',
              `搜索服务不可达或全部断言取证失败：${failures.join('；') || '无命中'}`,
            );
          }
          const queryByUrl = new Map<string, string>();
          for (const row of collected) {
            if (!queryByUrl.has(row.hit.url)) queryByUrl.set(row.hit.url, row.query);
          }
          const items = dedupeByUrl(collected.map((row) => row.hit)).map((hit, idx) => ({
            idx,
            query: queryByUrl.get(hit.url) ?? '',
            title: hit.title,
            url: hit.url,
            snippet: hit.snippet,
          }));
          await store.addVerificationItems(verification.id, items);

          // ③ 判定（模型步）：三态 + 引用校验，不合格重问一次。
          const judge = await stepGateway();
          const judgeHooks = taskModelHooks({
            scene: 'verify_judge',
            workId,
            taskId: task.id,
            model: judge.gateway.model,
            repos,
            logger,
            role: 'research',
          });
          const judgeUser = buildVerifyJudgeUser(assertions, items);
          let findings: ParsedVerificationFinding[] | null = null;
          let lastFailure = '';
          for (let attemptNo = 0; attemptNo < 2 && findings === null; attemptNo += 1) {
            const result = await callModel(
              judge.gateway,
              {
                messages: [
                  { role: 'system', content: VERIFY_JUDGE_SYSTEM },
                  {
                    role: 'user',
                    content:
                      attemptNo === 0
                        ? judgeUser
                        : `${judgeUser}\n\n上一次输出不合格（${lastFailure}）。请重新判定：assertionId 只能取上面列出的 id，每条都要覆盖，verdict 三选一，sourceIdx 只能引用 0–${String(items.length - 1)}。只输出 JSON。`,
                  },
                ],
                maxTokens: 4_096,
                temperature: 0.2,
                ...(judge.sampling === undefined ? {} : { sampling: judge.sampling }),
              },
              judgeHooks,
            );
            const parsed = parseVerificationFindings(result.text, assertions, items.length);
            if (parsed === null) {
              lastFailure = '输出不是合格的发现清单（断言未全覆盖 / 引用了不存在的 id 或来源序号）';
              continue;
            }
            findings = parsed;
          }
          if (findings === null) throw new Error(`核实判定失败：${lastFailure}`);
          await store.updateVerification(verification.id, { findings, status: 'done' });
        }),
      );
      return { verificationId: verification.id, taskId: task.id };
    },

    async getVerification(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const verification = await store.getLatestVerification(workId);
      if (verification === null) return { verification: null };
      const items = await store.listVerificationItems(verification.id);
      return {
        verification: {
          verificationId: verification.id,
          taskId: verification.taskId,
          outlineId: verification.outlineId,
          provider: verification.provider,
          assertions: verification.assertions,
          findings: verification.findings,
          status: verification.status,
          createdAt: verification.createdAt,
          items: items.map((item) => ({
            idx: item.idx,
            query: item.query,
            title: item.title,
            url: item.url,
            snippet: item.snippet,
          })),
        },
      };
    },

    async decideVerificationFindings(verificationId, decisions) {
      const store = requireStore();
      if (decisions.length === 0) throw validationError('decisions 不能为空');
      for (const decision of decisions) {
        if (typeof decision.assertionId !== 'string' || decision.assertionId === '') {
          throw validationError('decisions 每项的 assertionId 必须是非空字符串');
        }
        if (!(VERIFY_DECISIONS as readonly string[]).includes(decision.decision)) {
          throw validationError(`decision 必须是 ${VERIFY_DECISIONS.join('/')}`);
        }
      }
      const findings = await store.decideVerificationFindings(
        verificationId,
        decisions.map((decision) => ({
          assertionId: decision.assertionId,
          decision: decision.decision as VerifyDecision,
        })),
      );
      return { findings };
    },

    async getResearchSuggestions(workId) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const entities = await researchEntityNames(workId).catch(() => []);
      return { queries: buildSuggestedQueries(entities, work.genre ?? null) };
    },

    async createOutlineChange(workId, input) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const from = input.affectedFromChapter;
      const to = input.affectedToChapter;
      if (!Number.isInteger(from) || !Number.isInteger(to) || from <= 0 || to < from) {
        throw validationError(`受影响区间不合法（${String(from)} → ${String(to)}），需为正整数且末章号不小于首章号`);
      }
      if (input.proposed.length === 0) throw validationError('proposed 不能为空：没有内容的提案无法采纳');
      // 提案只能动它声明的那段区间。放行越界章号会让「采纳」悄悄改写区间外的章纲，
      // 而那正是 FR-06.4 要防的事（未确认前不修改后续章纲）。
      const outside = input.proposed.filter(
        (chapter) => !Number.isInteger(chapter.chapterNo) || chapter.chapterNo < from || chapter.chapterNo > to,
      );
      if (outside.length > 0) {
        throw validationError(
          `proposed 含区间外章号：${outside.map((chapter) => String(chapter.chapterNo)).join('、')}（允许 ${String(from)}–${String(to)}）`,
        );
      }
      if (input.proposedAtChapter !== undefined && input.proposedAtChapter !== null
        && (!Number.isInteger(input.proposedAtChapter) || input.proposedAtChapter <= 0)) {
        throw validationError('proposedAtChapter 需为正整数');
      }
      const created = await store.createOutlineChange({
        workId,
        proposedAtChapter: input.proposedAtChapter ?? null,
        original: input.original,
        proposed: input.proposed,
        affectedFromChapter: from,
        affectedToChapter: to,
      });
      return asRecord(created);
    },

    async listOutlineChanges(workId, status) {
      const store = requireStore();
      const known = ['pending', 'accepted', 'rejected', 'partial'] as const;
      if (status !== undefined && !(known as readonly string[]).includes(status)) {
        throw validationError(`status 只能是 ${known.join('/')}（当前 ${status}）`);
      }
      const items = await store.listOutlineChanges(
        workId,
        status as (typeof known)[number] | undefined,
      );
      return { items: asRecords(items) };
    },

    async decideOutlineChange(id, decision, applied) {
      const store = requireStore();
      if (decision !== 'accept' && decision !== 'partial' && decision !== 'reject') {
        throw validationError(`decision 只能是 accept/partial/reject（当前 ${decision}）`);
      }
      if (decision === 'partial' && (applied === undefined || applied.length === 0)) {
        throw validationError('partial 必须带 applied：要采纳哪些章纲得说清楚，否则与 accept 无异');
      }
      const result = await store.decideOutlineChange(id, {
        decision,
        ...(applied === undefined ? {} : { applied }),
      });
      return asRecord(result);
    },

    async clarify(workId, messages) {
      const store = requireStore();
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      if (messages.length === 0) throw validationError('messages 不能为空');
      if (messages.length > 30) throw limitError('单轮澄清最多 30 条消息');
      const resolvedClarify = await gatewayFor('clarify');
      if (resolvedClarify === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法进行需求澄清', {
          actionUrl: '/settings/models',
        });
      }
      const { gateway, sampling } = resolvedClarify;
      await requireExfiltrationAck();
      // 本机小模型 JSON 输出易被截断（llama n_predict 上限），解析失败重试一次再放弃。
      let parsed: Record<string, unknown> | null = null;
      let clarifyParseError: unknown = null;
      for (let attemptNo = 0; attemptNo < 2; attemptNo += 1) {
        try {
          const result = await gateway.streamChat({
            messages: [
              {
                role: 'system',
                content:
                  '你是小说创作需求澄清助手。问题优先问主角的独特欲望、人物关系与限制条件，不问泛泛的题材偏好。只输出 JSON：{"questions":[最多3条]} 或 {"proposal":{"logline","coreConflict","protagonist","pacing","lengthTarget","referenceStrategy"}}。单轮问题不超过 3 条。',
              },
              ...messages.map((message) => ({ role: message.role, content: message.content })),
            ],
            temperature: 0.5,
            maxTokens: 8_192,
            sampling,
          });
          parsed = parseJsonObject(result.text);
          clarifyParseError = null;
          break;
        } catch (error) {
          clarifyParseError = error;
        }
      }
      if (parsed === null) {
        throw new ApiError(422, 'E_JSON_TRUNCATED', '需求澄清：模型输出的 JSON 不完整，请重试或更换模型', {
          cause: clarifyParseError instanceof Error ? clarifyParseError.message : String(clarifyParseError),
        });
      }
      if (Array.isArray(parsed.questions)) {
        return { questions: asStringArray(parsed.questions).slice(0, 3) };
      }
      if (typeof parsed.proposal === 'object' && parsed.proposal !== null) {
        return { proposal: parsed.proposal };
      }
      throw new ApiError(502, 'E_MODEL_5XX', '模型未返回 questions 或 proposal');
    },

    async listMaterials(input) {
      const store = requireStore();
      const work = await store.getWork(input.workId);
      if (work === null) throw notFoundError(`作品 ${input.workId} 不存在`);
      return store.listMaterials(input);
    },

    async createMaterial(input) {
      const store = requireStore();
      const workId = String(input.workId ?? '');
      const work = await store.getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const kind = String(input.kind ?? '');
      if (!['snippet', 'synopsis', 'idea', 'excerpt'].includes(kind)) {
        throw validationError('kind 必须是 snippet/synopsis/idea/excerpt');
      }
      const content = typeof input.content === 'string' ? input.content.trim() : '';
      if (content === '') throw validationError('content 不能为空');
      return store.createMaterial({
        workId,
        kind: kind as 'snippet' | 'synopsis' | 'idea' | 'excerpt',
        title: typeof input.title === 'string' ? input.title : null,
        content,
        tags: asStringArray(input.tags),
        ...(input.source === undefined ? {} : { source: input.source }),
      });
    },

    async getMaterial(id) {
      const material = await requireStore().getMaterial(id);
      if (material === null) throw notFoundError(`素材 ${id} 不存在`);
      return material;
    },

    async updateMaterial(id, patch) {
      const store = requireStore();
      const material = await store.getMaterial(id);
      if (material === null) throw notFoundError(`素材 ${id} 不存在`);
      if (patch.kind !== undefined && !['snippet', 'synopsis', 'idea', 'excerpt'].includes(String(patch.kind))) {
        throw validationError('kind 必须是 snippet/synopsis/idea/excerpt');
      }
      if (patch.content !== undefined && (typeof patch.content !== 'string' || patch.content.trim() === '')) {
        throw validationError('content 不能为空');
      }
      const clean = { ...patch };
      if (patch.tags !== undefined) clean.tags = asStringArray(patch.tags);
      return store.updateMaterial(id, clean as never);
    },

    async deleteMaterial(id) {
      const store = requireStore();
      const material = await store.getMaterial(id);
      if (material === null) throw notFoundError(`素材 ${id} 不存在`);
      await store.deleteMaterial(id);
      return { deleted: true };
    },

    async search(input) {
      const q = input.q.trim();
      if (q === '') throw validationError('q 不能为空');
      const store = requireStore();
      const work = await store.getWork(input.workId);
      if (work === null) throw notFoundError(`作品 ${input.workId} 不存在`);
      const kinds = input.kinds === undefined ? ['ref', 'bible', 'material'] : [...input.kinds];
      const k = Math.min(Math.max(input.k ?? 10, 1), 50);
      const items: SearchResultItem[] = [];
      const embedding = await resolveEmbedding();
      let degraded = embedding === null;
      const routes: Record<string, unknown> = {};

      if (kinds.includes('ref')) {
        // 参考书是共享池：全局搜索收窄到「本作品挂着的书」（不限参与开关，搜索是探索性的）
        const attachedRefIds = (await store.listRefs(input.workId)).map((item) => item.id);
        const scopedRefIds =
          input.refIds === undefined
            ? attachedRefIds
            : attachedRefIds.filter((refId) => input.refIds?.includes(refId));
        if (pool !== null && scopedRefIds.length > 0) {
          const queryEmbedding = embedding === null ? null : await embedQuery(embedding, q);
          const result = await hybridSearch(asSqlDb(pool), {
            refIds: scopedRefIds,
            workId: input.workId,
            query: q,
            ...(queryEmbedding === null ? {} : { queryEmbedding }),
            k,
          });
          degraded = degraded || result.degraded;
          routes.refs = result.routes;
          for (const hit of result.hits) {
            items.push({
              kind: 'ref',
              id: hit.chunkId,
              title: hit.chapterTitle ?? '参考书片段',
              snippet: hit.body.slice(0, 200),
              score: hit.score,
              source: {
                refId: hit.refId,
                chapterId: hit.chapterId,
                chunkIdx: hit.chunkIdx,
                chapterIdx: hit.chapterIdx,
                routes: hit.routes,
              },
            });
          }
        } else {
          degraded = true;
        }
      }

      if (kinds.includes('bible') || kinds.includes('material')) {
        const hits = await store.searchKnowledge(input.workId, q, k);
        for (const hit of hits) {
          if (hit.kind === 'material' && !kinds.includes('material')) continue;
          if (hit.kind !== 'material' && !kinds.includes('bible')) continue;
          items.push({
            kind: hit.kind === 'material' ? 'material' : 'bible',
            id: hit.id,
            title: hit.title,
            snippet: hit.snippet.slice(0, 200),
            score: null,
            source: { knowledgeKind: hit.kind },
          });
        }
      }

      return { items, degraded, routes };
    },

    async getAppSettings() {
      const store = requireStore();
      const stored = await store.getAppSettings();
      return {
        exfiltrationAck: false,
        'backup.encrypt': false,
        researchProvider: RESEARCH_DEFAULT_PROVIDER,
        ...stored,
      };
    },

    async putAppSettings(patch) {
      if (Object.keys(patch).length === 0) throw validationError('settings 不能为空');
      if (patch.exfiltrationAck !== undefined && typeof patch.exfiltrationAck !== 'boolean') {
        throw validationError('exfiltrationAck 必须是布尔值');
      }
      if (
        patch.researchProvider !== undefined &&
        !(RESEARCH_PROVIDERS as readonly string[]).includes(String(patch.researchProvider))
      ) {
        throw validationError(`researchProvider 必须是 ${RESEARCH_PROVIDERS.join('/')}`);
      }
      if (patch.researchEnabledDefault !== undefined && typeof patch.researchEnabledDefault !== 'boolean') {
        throw validationError('researchEnabledDefault 必须是布尔值');
      }
      const store = requireStore();
      const stored = await store.putAppSettings(patch);
      return {
        exfiltrationAck: false,
        'backup.encrypt': false,
        researchProvider: RESEARCH_DEFAULT_PROVIDER,
        ...stored,
      };
    },

    async testModel(input) {
      // 中文输入法打出的全角标点（：／＝）是「配不通」的头号来源：Node 设 header 时抛
      // ByteString TypeError，被兜成「服务不可达」。先把可确定的映射拉回半角，
      // 剩下的坏字符由网关闸门点名报出（见 ai-engine/gateway/ascii-guard.ts）。
      const baseUrl = normalizeAsciiPunctuation(input.baseUrl.trim()).replace(/\/+$/u, '');
      const model = input.model.trim();
      const key = normalizeAsciiPunctuation(input.key.trim());
      // 「填的压根不是 Key」要在打网络之前说清：纯数字是 Key ID、带 * 是脱敏值、
      // 以 LTAI 开头是 RAM AccessKey——这三种都只会换来一句 401 invalid_api_key。
      const keyProblem = inspectKeyShape(key);
      if (keyProblem !== null) throw validationError(keyProblem.message);
      if (baseUrl === '' || model === '') {
        throw validationError('baseUrl / model 均不能为空');
      }
      // chat 只有在**非本机地址**时才强制 Key：嵌入/重排/本机 chat（Ollama、llama.cpp）
      // 都没有鉴权，在这里拦成「必填 Key」只会逼人给本机模型塞一个假 Key。
      // 真需要 Key 的远端服务会在探活时以 401 明确报出来，那才是准确信息。
      if (input.kind === 'chat' && key === '' && !isLocalBaseUrl(baseUrl)) {
        throw validationError('远端 chat 模型必须填写 Key（本机回环地址可留空）');
      }
      if (!/^https?:\/\//u.test(baseUrl)) throw validationError('baseUrl 必须是 http(s) 地址');
      if (input.kind !== 'chat' && input.kind !== 'embedding' && input.kind !== 'rerank') {
        throw validationError('kind 必须是 chat/embedding/rerank');
      }
      const rawProvider = input.provider?.trim() ?? '';
      const provider = rawProvider === '' ? 'openai-compatible' : rawProvider;
      if (config.fakeModel) {
        return { ok: true, kind: input.kind, model, provider: 'fake', latencyMs: 8 };
      }
      const startedAt = Date.now();
      try {
        if (input.kind === 'chat') {
          const gateway = createOpenAiCompatibleGateway({
            baseUrl,
            apiKey: key,
            model,
            provider,
            timeoutMs: 10_000,
          });
          await gateway.streamChat({ messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 });
        } else if (input.kind === 'rerank') {
          const rerank = createHttpRerankProvider({
            baseUrl,
            apiKey: key,
            model,
            provider,
            timeoutMs: 10_000,
          });
          // 用两条文档探活：只回一条也能验证端点与响应壳
          await rerank.rerank({ query: 'ping', documents: ['ping', 'pong'] });
        } else {
          // 探活超时与生成期同源：本机 Ollama 首次调用要把模型载入显存，10s 必然误判成「配不通」。
          const embedding = createOpenAiCompatibleEmbeddingProvider({
            baseUrl,
            apiKey: key,
            model,
            provider,
            timeoutMs: defaultEmbeddingTimeoutMs(baseUrl),
          });
          await embedding.embed(['ping']);
        }
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const message = error instanceof Error ? error.message : String(error);
        if (code === 'E_KEY_INVALID') throw new ApiError(409, 'E_KEY_INVALID', message, undefined);
        if (code === 'E_MODEL_TIMEOUT') throw new ApiError(504, 'E_MODEL_TIMEOUT', message);
        throw new ApiError(502, 'E_MODEL_5XX', `模型连通性测试失败：${message}`);
      }
      return { ok: true, kind: input.kind, model, provider, latencyMs: Date.now() - startedAt };
    },

    async listModels() {
      const models = await requireRepos().models.listAll();
      return { items: models.map((model) => modelView(model)) };
    },

    async listModelRoutes() {
      const reposStore = requireRepos();
      const [routes, models] = await Promise.all([
        reposStore.modelRoutes.list(),
        reposStore.models.listAll(),
      ]);
      const byId = new Map(models.map((model) => [model.id, model]));
      return {
        items: MODEL_TASK_TYPES.map((taskType) => {
          const route = routes.find((item) => item.taskType === taskType) ?? null;
          const primary = route?.primaryModelId === null || route?.primaryModelId === undefined
            ? null
            : byId.get(route.primaryModelId) ?? null;
          const fallbacks = (route?.fallbackModelIds ?? [])
            .map((id) => byId.get(id) ?? null)
            .filter((item): item is NonNullable<typeof item> => item !== null)
            .map((model) => modelBrief(model));
          return {
            taskType,
            label: MODEL_TASK_LABELS[taskType],
            primaryModelId: route?.primaryModelId ?? null,
            primary: primary === null ? null : modelBrief(primary),
            fallbackModelIds: route?.fallbackModelIds ?? [],
            fallbacks,
            params: route?.params ?? null,
            configured: route !== null && route.primaryModelId !== null,
          };
        }),
      };
    },

    async getModelSlots() {
      const reposStore = requireRepos();
      const [routes, models] = await Promise.all([
        reposStore.modelRoutes.list(),
        reposStore.models.listAll(),
      ]);
      const activeTasks =
        options.pool === null
          ? 0
          : (
              await options.pool
                .query<{ n: number }>(
                  `SELECT (
                     (SELECT count(*) FROM generations WHERE status = 'running')
                     + (SELECT count(*) FROM audit_runs WHERE status = 'running')
                   )::int AS n`,
                )
                .catch(() => null)
            )?.rows[0]?.n ?? 0;
      const byId = new Map(models.map((model) => [model.id, model]));
      const slots = {} as Record<ModelSlotType, Record<string, unknown> | null>;
      const configured = {} as Record<ModelSlotType, boolean>;
      for (const slot of MODEL_SLOT_TYPES) {
        const route = routes.find((item) => item.taskType === MODEL_SLOT_TASKS[slot]) ?? null;
        configured[slot] = route !== null;
        const model = route?.primaryModelId === null || route?.primaryModelId === undefined
          ? null
          : byId.get(route.primaryModelId) ?? null;
        if (model === null) {
          slots[slot] = null;
          continue;
        }
        const missing = MODEL_SLOT_REQUIRED_CAPABILITIES[slot].filter(
          (key) => model.capabilities?.[key] !== true,
        );
        const local =
          (typeof model.capabilities?.local === 'object' && model.capabilities.local !== null) ||
          isLocalBaseUrl(model.baseUrl ?? '') ||
          ['ollama', 'tei', 'llamacpp'].includes(model.provider);
        slots[slot] = {
          ...modelBrief(model),
          kind: model.kind,
          baseUrl: model.baseUrl,
          capabilities: model.capabilities,
          local,
          requiredCapabilities: MODEL_SLOT_REQUIRED_CAPABILITIES[slot],
          missingCapabilities: missing,
          ready: missing.length === 0,
        };
      }
      return { slots, configured, activeTasks };
    },

    async saveModelSlots(input) {
      const reposStore = requireRepos();
      const models = await reposStore.models.listAll();
      const byId = new Map(models.map((model) => [model.id, model]));
      const entries = Object.entries(input).filter(
        ([slot]) => (MODEL_SLOT_TYPES as readonly string[]).includes(slot),
      );
      if (entries.length === 0) throw validationError('至少提交一个模型槽位');

      // 换模型会停掉正在服务的本机进程；有生成/巡检在跑时先拒绝，避免把进行中的章节打断。
      if (options.pool !== null) {
        const active = await options.pool
          .query<{ n: number }>(
            `SELECT (
               (SELECT count(*) FROM generations WHERE status = 'running')
               + (SELECT count(*) FROM audit_runs WHERE status = 'running')
             )::int AS n`,
          )
          .catch(() => null);
        const running = active?.rows[0]?.n ?? 0;
        if (running > 0) {
          throw new ApiError(
            409,
            'E_MODEL_SWITCH_BUSY',
            `当前有 ${String(running)} 个生成/巡检任务在跑，完成或取消后再切换模型`,
            { activeTasks: running },
          );
        }
      }

      const problems: string[] = [];
      for (const [rawSlot, rawId] of entries) {
        const slot = rawSlot as ModelSlotType;
        const label = MODEL_SLOT_LABELS[slot];
        if (rawId === null || rawId === undefined || rawId === '') continue;
        const model = byId.get(String(rawId));
        if (model === undefined) {
          problems.push(`${label}绑定的模型不存在`);
          continue;
        }
        if (model.status === 'disabled') {
          problems.push(`${label}绑定的模型 ${model.modelName} 已停用`);
          continue;
        }
        if (model.kind !== MODEL_SLOT_KIND[slot]) {
          problems.push(`${label}需要 ${MODEL_SLOT_KIND[slot]} 模型，${model.modelName} 是 ${model.kind}`);
          continue;
        }
        const local = model.capabilities?.['local'];
        if (
          typeof local === 'object'
          && local !== null
          && (local as Record<string, unknown>)['compatible'] === false
        ) {
          const note = (local as Record<string, unknown>)['compatibilityNote'];
          problems.push(
            `${label}「${model.modelName}」当前运行时不可用${typeof note === 'string' && note !== '' ? `：${note}` : ''}`,
          );
          continue;
        }
        const missing = MODEL_SLOT_REQUIRED_CAPABILITIES[slot].filter(
          (key) => model.capabilities?.[key] !== true,
        );
        if (missing.length > 0) {
          problems.push(`${label}「${model.modelName}」缺少能力：${missing.join('、')}`);
          continue;
        }
        if (slot === 'embedding') {
          const rawDim = model.capabilities?.embedding_dim ?? model.capabilities?.dim;
          const dim = typeof rawDim === 'number' && Number.isInteger(rawDim) && rawDim > 0
            ? rawDim
            : VECTOR_COLUMN_DIM;
          if (dim !== VECTOR_COLUMN_DIM) {
            problems.push(`${label}「${model.modelName}」维度 ${String(dim)} ≠ 库内 ${String(VECTOR_COLUMN_DIM)}`);
          }
        }
      }
      if (problems.length > 0) {
        throw new ApiError(409, 'E_MODEL_SLOT_INVALID', `模型槽位未保存：${problems.join('；')}`, {
          problems,
        });
      }

      // 换嵌入模型不是换一个进程那么简单：旧向量由另一模型生成，查询向量不可比。
      // 有存量向量时先拒绝，等重建流程完成再切换；宁可检索降级，也不混用两套向量。
      //
      // 判据只拦「明确登记过、且属于另一个模型」的行。`model_id IS NULL` 是**来源未留痕**
      // （2026-10-29 之前的写入路径全都没传 modelId，真机库 45669 行无一例外），
      // 把它们也算成"旧模型产物"会让这个守卫永远满足不了——重嵌一遍写完还是 NULL，
      // 于是嵌入槽位再也保存不了，还会连带把同一次 PUT 里的重排槽位一起回滚。
      // 维度一致性由上面的槽位校验和列约束 `dim = 2560` 单独保证，不靠这个判据。
      const embeddingEntry = entries.find(([slot]) => slot === 'embedding');
      if (embeddingEntry !== undefined && options.pool !== null) {
        const nextEmbeddingId =
          embeddingEntry[1] === null || embeddingEntry[1] === undefined || embeddingEntry[1] === ''
            ? null
            : String(embeddingEntry[1]);
        const previous = await reposStore.modelRoutes.get('embedding').catch(() => null);
        if (nextEmbeddingId !== null && previous?.primaryModelId !== nextEmbeddingId) {
          const counted = await options.pool
            .query<{ stale: number; untracked: number }>(
              `SELECT
                 count(*) FILTER (WHERE model_id IS NOT NULL AND model_id <> $1)::int AS stale,
                 count(*) FILTER (WHERE model_id IS NULL)::int AS untracked
               FROM chunk_vec`,
              [nextEmbeddingId],
            )
            .catch(() => null);
          const stale = counted?.rows[0]?.stale ?? 0;
          const untracked = counted?.rows[0]?.untracked ?? 0;
          if (stale > 0) {
            throw new ApiError(
              409,
              'E_EMBEDDING_REBUILD_REQUIRED',
              `库里有 ${String(stale)} 条**另一个嵌入模型**生成的向量，换模型必须先重建向量；本次未保存任何槽位`,
              { staleVectors: stale, untrackedVectors: untracked },
            );
          }
          if (untracked > 0) {
            logger.warn('切换嵌入模型：存量向量没有登记来源模型，按未留痕放行', {
              untrackedVectors: untracked,
              nextEmbeddingId,
            });
          }
        }
      }

      // 先全部校验再写，避免一条坏配置把另外四条已写进路由。
      for (const [rawSlot, rawId] of entries) {
        const slot = rawSlot as ModelSlotType;
        const taskType = MODEL_SLOT_TASKS[slot];
        const primaryModelId = rawId === null || rawId === undefined || rawId === '' ? null : String(rawId);
        const existing = await reposStore.modelRoutes.get(taskType).catch(() => null);
        const fallback =
          slot === 'writer' || slot === 'auditor' || slot === 'memory'
            ? (existing?.fallbackModelIds ?? []).filter((id) => {
                if (id === primaryModelId) return false;
                // 旧路由里可能留着未选中的本机备援；本机模型只能由槽位显式选中，
                // 否则故障切换会切到一个没有进程的端口。
                const model = byId.get(id);
                return model !== undefined && !isLocalBaseUrl(model.baseUrl ?? '');
              })
            : [];
        await reposStore.modelRoutes.upsert({
          taskType,
          primaryModelId,
          fallbackModelIds: fallback,
          params: existing?.params ?? null,
        });
      }
      return this.getModelSlots();
    },

    async saveModelRoute(input) {
      const rawTask = String(input.taskType ?? input.task_type ?? '');
      if (!(MODEL_TASK_TYPES as readonly string[]).includes(rawTask)) {
        throw validationError(`taskType 必须是任务类型之一：${MODEL_TASK_TYPES.join('/')}`);
      }
      const taskType = rawTask as ModelTaskType;
      const kind = taskType === 'embedding' ? 'embedding' : taskType === 'rerank' ? 'rerank' : 'chat';
      const reposStore = requireRepos();
      const models = await reposStore.models.listAll();
      const byId = new Map(models.map((model) => [model.id, model]));

      const rawPrimary = input.primaryModelId ?? input.primary_model_id ?? null;
      let primaryModelId: string | null = null;
      if (rawPrimary !== null && rawPrimary !== undefined && rawPrimary !== '') {
        const primary = byId.get(String(rawPrimary));
        if (primary === undefined) throw validationError(`主模型 ${String(rawPrimary)} 不存在`);
        if (primary.kind !== kind) {
          throw validationError(`${MODEL_TASK_LABELS[taskType]}任务需要 ${kind} 模型，${primary.modelName} 是 ${primary.kind}`);
        }
        if (primary.status === 'disabled') throw validationError('主模型已停用');
        primaryModelId = primary.id;
      }

      const rawFallback = input.fallbackModelIds ?? input.fallback_model_ids ?? [];
      if (!Array.isArray(rawFallback)) throw validationError('fallbackModelIds 必须是数组');
      const fallbackIds: string[] = [];
      for (const id of rawFallback) {
        const model = byId.get(String(id));
        if (model === undefined) throw validationError(`备用模型 ${String(id)} 不存在`);
        if (model.kind !== kind) throw validationError(`备用模型 ${model.modelName} 不是 ${kind} 类型`);
        if (model.status === 'disabled') throw validationError(`备用模型 ${model.modelName} 已停用`);
        if (!fallbackIds.includes(model.id) && model.id !== primaryModelId) fallbackIds.push(model.id);
      }

      const params =
        typeof input.params === 'object' && input.params !== null && !Array.isArray(input.params)
          ? (input.params as Record<string, unknown>)
          : null;
      const route = await reposStore.modelRoutes.upsert({
        taskType,
        primaryModelId,
        fallbackModelIds: fallbackIds,
        params,
      });
      return {
        taskType: route.taskType,
        label: MODEL_TASK_LABELS[taskType],
        primaryModelId: route.primaryModelId,
        fallbackModelIds: route.fallbackModelIds,
        params: route.params,
        configured: route.primaryModelId !== null,
      };
    },

    async listPrices() {
      const items = await requireRepos().prices.list();
      return {
        items: items.map((price) => ({
          modelName: price.modelName,
          currency: price.currency,
          inputPer1mMicro: price.inputPer1mMicro.toString(),
          outputPer1mMicro: price.outputPer1mMicro.toString(),
          cacheHitInputPer1mMicro: price.cacheHitInputPer1mMicro?.toString() ?? null,
          peakMultiplier: price.peakMultiplier,
          windows: price.windows,
          effectiveFrom: price.effectiveFrom,
        })),
      };
    },

    async savePrice(input) {
      const modelName = String(input.modelName ?? input.model_name ?? '').trim();
      if (modelName === '') throw validationError('modelName 必传');
      const inputMicro = parseMicroAmount(input.inputPer1mMicro ?? input.input_per_1m_micro, 'inputPer1mMicro');
      const outputMicro = parseMicroAmount(input.outputPer1mMicro ?? input.output_per_1m_micro, 'outputPer1mMicro');
      const cacheHitRaw = input.cacheHitInputPer1mMicro ?? input.cache_hit_input_per_1m_micro;
      const cacheHitMicro =
        cacheHitRaw === undefined || cacheHitRaw === null || cacheHitRaw === ''
          ? null
          : parseMicroAmount(cacheHitRaw, 'cacheHitInputPer1mMicro');
      const peakRaw = input.peakMultiplier ?? input.peak_multiplier;
      const peakMultiplier =
        peakRaw === undefined || peakRaw === null || peakRaw === ''
          ? null
          : Number(peakRaw);
      if (peakMultiplier !== null && (!Number.isFinite(peakMultiplier) || peakMultiplier <= 0 || peakMultiplier > 100)) {
        throw validationError('peakMultiplier 必须在 (0, 100] 之间');
      }
      const windows = parsePriceWindows(input.windows);
      const effectiveFromRaw = input.effectiveFrom ?? input.effective_from;
      const effectiveFrom =
        typeof effectiveFromRaw === 'string' && effectiveFromRaw !== ''
          ? new Date(effectiveFromRaw)
          : undefined;
      if (effectiveFrom !== undefined && Number.isNaN(effectiveFrom.getTime())) {
        throw validationError('effectiveFrom 必须是合法时间');
      }
      const price = await requireRepos().prices.upsert({
        modelName,
        inputPer1mMicro: inputMicro,
        outputPer1mMicro: outputMicro,
        cacheHitInputPer1mMicro: cacheHitMicro,
        peakMultiplier,
        windows,
        ...(effectiveFrom === undefined ? {} : { effectiveFrom }),
      });
      return {
        modelName: price.modelName,
        currency: price.currency,
        inputPer1mMicro: price.inputPer1mMicro.toString(),
        outputPer1mMicro: price.outputPer1mMicro.toString(),
        cacheHitInputPer1mMicro: price.cacheHitInputPer1mMicro?.toString() ?? null,
        peakMultiplier: price.peakMultiplier,
        windows: price.windows,
        effectiveFrom: price.effectiveFrom,
      };
    },

    async saveModel(input) {
      const reposStore = requireRepos();
      const vault = requireVault();
      const mode = input.mode === 'platform' ? 'platform' : input.mode === 'byok' ? 'byok' : null;
      if (mode === null) throw validationError('mode 必须是 byok/platform');
      const kind =
        input.kind === 'embedding'
          ? 'embedding'
          : input.kind === 'chat'
            ? 'chat'
            : input.kind === 'rerank'
              ? 'rerank'
              : null;
      if (kind === null) throw validationError('kind 必须是 chat/embedding/rerank');
      const provider = String(input.provider ?? '').trim();
      const modelName = String(input.modelName ?? input.model_name ?? '').trim();
      if (provider === '' || modelName === '') throw validationError('provider / modelName 必传');
      // 全角标点先拉回半角（同 testModel 口径）：存进 KeyVault 的必须是干净 ASCII，
      // 否则每次调用都在网关层炸成「不可达」，而且错误信息与真实原因无关。
      const rawBaseUrl = typeof input.baseUrl === 'string'
        ? normalizeAsciiPunctuation(input.baseUrl.trim()).replace(/\/+$/u, '')
        : '';
      // chat 与 rerank 都必须有地址（rerank 是独立 HTTP 服务，不像嵌入有默认厂商端点）
      if ((kind === 'chat' || kind === 'rerank') && rawBaseUrl === '') {
        throw validationError(`${kind} 模型必须配置 baseUrl`);
      }
      if (rawBaseUrl !== '' && !/^https?:\/\//u.test(rawBaseUrl)) throw validationError('baseUrl 必须是 http(s) 地址');
      const capabilities =
        typeof input.capabilities === 'object' && input.capabilities !== null && !Array.isArray(input.capabilities)
          ? (input.capabilities as Record<string, unknown>)
          : null;
      const priority = Number.isInteger(input.priority) ? Number(input.priority) : 0;

      const existing = await reposStore.models.findByUnique({ mode, provider, kind, modelName });
      let record =
        existing === null
          ? await reposStore.models.create({
              mode,
              provider,
              kind,
              modelName,
              baseUrl: rawBaseUrl === '' ? null : rawBaseUrl,
              capabilities,
              priority,
            })
          : await reposStore.models.update(existing.id, {
              baseUrl: rawBaseUrl === '' ? null : rawBaseUrl,
              capabilities,
              priority,
            });

      const key = typeof input.key === 'string' ? normalizeAsciiPunctuation(input.key.trim()) : '';
      if (key !== '') {
        // 与 testModel 同口径：先挡住「根本不是 Key」的三种形态，再谈长度。
        const keyProblem = inspectKeyShape(key);
        if (keyProblem !== null) throw validationError(keyProblem.message);
        if (key.length < 8) throw validationError('Key 长度过短');
        await vault.set(record.id, key, provider);
        record = await reposStore.models.update(record.id, {
          keyLast4: key.slice(-4),
          status: 'unverified',
        });
      }
      return modelView(record);
    },

    async testModelById(id) {
      const reposStore = requireRepos();
      const vault = requireVault();
      const record = await reposStore.models.getById(id);
      if (record === null) throw notFoundError(`模型配置 ${id} 不存在`);
      const key = (await vault.get(id)) ?? '';
      // 只有 chat 且**非本机地址**时才需要 Key：嵌入/重排/本机 chat 的服务（Ollama / TEI / llama.cpp）
      // 没有鉴权，挡住探活就等于「配好了本机模型却在设置页永远测不通」，而生成期其实能用。
      if (record.kind === 'chat' && key.trim() === '' && !isLocalBaseUrl(record.baseUrl ?? '')) {
        throw new ApiError(409, 'E_KEY_MISSING', '该远端模型没有可用 Key（可能已删除）', {
          actionUrl: '/settings/models',
        });
      }
      if (config.fakeModel) {
        const updated = await reposStore.models.update(id, {
          status: 'verified',
          lastTestedAt: new Date(),
          testResult: { ok: true, fake: true },
        });
        return { ...modelView(updated), ok: true, latencyMs: 8 };
      }

      const startedAt = Date.now();
      let capabilities = { ...(record.capabilities ?? {}) };
      let fileReference: { ok: boolean; error?: string } | null = null;
      try {
        if (record.kind === 'chat') {
          const gateway = createGatewayFromConfig(record, key, { timeoutMs: 10_000 });
          await gateway.streamChat({ messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 });
        } else if (record.kind === 'rerank') {
          if (record.baseUrl === null) throw new Error('rerank 配置缺少 baseUrl');
          const rerank = createHttpRerankProvider({
            baseUrl: record.baseUrl,
            apiKey: key,
            model: record.modelName,
            provider: record.provider,
            timeoutMs: 10_000,
          });
          await rerank.rerank({ query: 'ping', documents: ['ping', 'pong'] });
        } else {
          if (record.baseUrl === null) throw new Error('embedding 配置缺少 baseUrl');
          const embedding = createOpenAiCompatibleEmbeddingProvider({
            baseUrl: record.baseUrl,
            apiKey: key,
            model: record.modelName,
            provider: record.provider,
            // 与生成期同一套超时（含本机 5 分钟兜底），否则本机模型冷启动必然测不通
            timeoutMs: embeddingTimeoutMs(record.capabilities, record.baseUrl),
          });
          await embedding.embed(['ping']);
        }
        if (record.kind === 'chat' && capabilities.file_reference === true) {
          fileReference = await smokeFileReference(record, key);
          if (!fileReference.ok) capabilities = { ...capabilities, file_reference: false };
        }
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const message = error instanceof Error ? error.message : String(error);
        await reposStore.models
          .update(id, { status: 'unverified', lastTestedAt: new Date(), testResult: { ok: false, message } })
          .catch(() => undefined);
        if (code === 'E_KEY_INVALID') throw new ApiError(409, 'E_KEY_INVALID', message);
        if (code === 'E_MODEL_TIMEOUT') throw new ApiError(504, 'E_MODEL_TIMEOUT', message);
        throw new ApiError(502, 'E_MODEL_5XX', `模型连通性测试失败：${message}`);
      }
      const latencyMs = Date.now() - startedAt;
      const updated = await reposStore.models.update(id, {
        status: 'verified',
        capabilities,
        lastTestedAt: new Date(),
        testResult: { ok: true, latencyMs, fileReference },
      });
      return {
        ...modelView(updated),
        ok: true,
        latencyMs,
        capabilities,
        fileReference,
      };
    },

    async deleteModel(id) {
      const reposStore = requireRepos();
      const vault = requireVault();
      await vault.delete(id);
      await reposStore.models.delete(id);
      return { deleted: true as const };
    },

    async drain() {
      while (jobs.size > 0) {
        await Promise.allSettled([...jobs]);
      }
    },
  };

  /**
   * S-01：给「继续」一个真正的恢复入口。
   *
   * 档案抽取是耗时最长的任务（≤200 章 × 40–100s），也是作者最可能中途退出/被系统杀掉的
   * 一类。它的续跑语义已经存在（`startArchiveExtraction` 带 resumeRunId 只补未抽的章），
   * 这里把它接到 requeue 派发器上：先作废旧任务（否则同类型活跃任务会撞唯一索引），
   * 再按上次的 run 续跑。其余类型没有干净入口，保持「不支持继续，请重新发起」。
   *
   * 两个坑：
   * - `ux_active_task` 把 queued/running/paused 都算活跃，旧任务必须挪到 cancelled 才能建新任务；
   * - 执行体被 kill 时 run 仍停在 running，而 `startArchiveExtraction` 见到 running 会 409，
   *   所以先把这条死 run 收尾成 failed（已完成单元的收据不动，续跑只补未抽章）。
   */
  taskResumers.register('archive_extract', async (task) => {
    const localStore = requireStore();
    const repos = requireRepos();
    const payload = (task.payload ?? {}) as Record<string, unknown>;
    const source = payload['source'] === 'own' ? 'own' : 'reference';
    const payloadRunId = typeof payload['resumeRunId'] === 'string' ? payload['resumeRunId'] : null;
    // 优先用任务自己记的 run；没记（老任务）就退到作品最近一次运行。
    const latest =
      payloadRunId === null
        ? await localStore.getLatestExtractionRun(task.workId)
        : (await localStore.getExtractionRun(payloadRunId))?.run ?? null;
    if (latest !== null && latest.status === 'running') {
      await localStore.finishExtractionRun(latest.id, {
        status: 'failed',
        doneChapters: latest.doneChapters,
        skippedChapters: latest.skippedChapters,
        errorCode: 'E_QUEUE_LOST',
      });
    }
    await repos.tasks.cancel(task.id);
    await runtime.startArchiveExtraction(task.workId, {
      source,
      ...(latest === null ? {} : { resumeRunId: latest.id }),
    });
  });

  return runtime;
}
