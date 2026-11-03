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
  embedQuery,
  embedRefChunks,
  hybridSearch,
  importReferenceBook,
  extractArchive,
  parkOllamaEmbedding,
  shouldParkEmbeddingForLocalWriter,
  mergeExtraction,
  computeStyleMetrics,
  VECTOR_COLUMN_DIM,
  type ArchiveExtraction,
  type ChatGateway,
  type EmbeddingProvider,
  type ExtractionOutage,
  type ExtractionStepReceipt,
} from '@novel/ai-engine';
import {
  L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
  L4_OUTLINE_EXPAND_TEMPLATE_V1,
  L4_OUTLINE_REFINE_TEMPLATE_V1,
  L4_OUTLINE_TEMPLATE_V2,
  renderTemplate,
} from '@novel/prompt-kit';
import {
  MODEL_SLOT_KIND,
  MODEL_SLOT_LABELS,
  MODEL_SLOT_REQUIRED_CAPABILITIES,
  MODEL_SLOT_TASKS,
  MODEL_SLOT_TYPES,
  MODEL_TASK_LABELS,
  MODEL_TASK_TYPES,
  defaultEmbeddingTimeoutMs,
  isLocalBaseUrl,
  refFileNameFor,
  resolveChatSampling,
  type ChatSampling,
  type ModelSlotSelection,
  type ModelSlotType,
  type ModelTaskType,
  type RefFileFormat,
} from '@novel/shared-types';
import { hashFile, tidyRefFiles, type RefTidyReport } from './ref-files';
import {
  createAuthoringStore,
  createPoolExecutor,
  createPromptStore,
  createRepositories,
  dumpDatabase,
  type ArchiveInput,
  type ArchiveRecord,
  type AuthoringStore,
  type KeyVault,
  type BibleEntity,
  type BibleRecord,
  type MaterialRecord,
  type OutlineCandidate,
  type OutlineCandidateBatchRecord,
  type OutlineChapterInput,
  type OutlineDetailRecord,
  type OutlineRecord,
  type ModelConfigRecord,
  type Page,
  type PgPool,
  type RefChapterRecord,
  type RepositorySet,
  type WorkDetailRecord,
  type WorkListRecord,
  type WorkSettingsRecord,
} from '@novel/storage';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { resolveChatModel, resolveEmbeddingModel } from '../models/resolver';
import { resolveEmbeddingProvider, embeddingTimeoutMs } from '../models/embedding-factory';
import { ApiError, limitError, notFoundError, validationError } from '../api/errors';
import { recallReferencePassages } from '../chapter/ref-recall';
import {
  L0_REQUIRED_FIELDS,
  OUTLINE_CANDIDATE_COUNT_MAX,
  OUTLINE_CANDIDATE_COUNT_MIN,
  OUTLINE_REFERENCE_DIGEST_MAX_CHARS,
  OUTLINE_REFERENCE_EXCERPTS_MAX_CHARS,
  buildCurrentOutlineText,
  buildParentOutlineText,
  buildReferenceDigest,
  buildReferenceExcerpts,
  candidateMaxTokens,
  normalizeOutlinePrompt,
  parseOutlineCandidateOutput,
  pickOutlineAngles,
  resolveCandidateChapterCount,
  validateOutlineCandidate,
  type OutlineLevel,
  type OutlineReferenceArchive,
} from './outline-candidates';

export { L0_REQUIRED_FIELDS } from './outline-candidates';

export const MAX_REF_WORDS = 1_000_000;
/** 单次档案抽取的章节上限（超出的章节留到下次运行，避免一次抽整本烧钱）。 */
export const MAX_ARCHIVE_CHAPTERS = 200;
export const MAX_REFS_PER_WORK = 10;

/** 圣经四大实体（路由与运行时共用的唯一口径）。 */
const BIBLE_ENTITIES: readonly BibleEntity[] = ['characters', 'world', 'timeline', 'foreshadows'];

export type GatewayKind = 'clarify' | 'outline' | 'archive';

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
  elaborate: '落实建议，并在当前层级内补足事件、信息增量、钩子、章功能与目标字数等可执行细节。',
};

export interface AuthoringRuntimeOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly pool: PgPool | null;
  /** 按用途取网关；返回 null = 未配置（调用方返回 E_KEY_MISSING）。 */
  readonly gatewayFactory?: (kind: GatewayKind) => ChatGateway | null;
  readonly embedding?: EmbeddingProvider;
  /** 删除作品前的自动备份（默认 pg_dump -Fc）；测试可注入。 */
  readonly backup?: (workId: string) => Promise<void>;
  /** 删除作品后清理外部资源（S2-API-03：远端记忆文件）；失败不阻断删除。 */
  readonly onWorkDeleted?: (workId: string) => Promise<void>;
  readonly store?: AuthoringStore;
  /** KeyVault（S2-API-01）：无 gatewayFactory 时按 model_configs 选模型并解 Key。 */
  readonly vault?: KeyVault;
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
  /** 从作品上摘书；若这是最后一个挂载，连带删除库中书与文件。 */
  deleteRef(workId: string, refId: string): Promise<{ deleted: true; detached: boolean }>;
  /** 只解除挂载、保留库中书（素材池的书摘下来后仍可被别的作品挂）。 */
  detachRef(workId: string, refId: string): Promise<{ refId: string; detached: true; otherWorks: number }>;
  /** 开关某本书是否参与融合（PRD FR-05 的「参考书数量」在这里成为真约束）。 */
  setRefParticipate(workId: string, refId: string, participate: boolean): Promise<Record<string, unknown>>;

  /**
   * 抽档案。`source='reference'`（默认）从参与融合的参考书抽；
   * `source='own'` 从本作品自己的章节（当前版本）抽——新写长篇时先给自己建档案，不必先挂参考书。
   */
  startArchiveExtraction(
    workId: string,
    options?: { readonly source?: 'reference' | 'own'; readonly resumeRunId?: string },
  ): Promise<{
    taskId: string;
    runId: string;
    /** 本次来源下可抽的章节总数（不只是一批）。 */
    totalChapters: number;
    /** 本次实际处理的章节数（受单次上限约束）。 */
    batchChapters: number;
    source: 'reference' | 'own';
    resumed: boolean;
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
  confirmOutline(id: string): Promise<OutlineRecord>;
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
  ): Promise<{ batchId: string; taskId: string }>;
  listOutlineRefinements(outlineId: string): Promise<{ batch: OutlineCandidateBatchRecord | null }>;
  /** 把已确认的 L0/L1 展开为下一级（L1/L2）候选。 */
  startOutlineExpansion(
    outlineId: string,
    input: OutlineExpansionInput,
  ): Promise<{ batchId: string; taskId: string }>;
  listOutlineExpansions(outlineId: string): Promise<{ batch: OutlineCandidateBatchRecord | null }>;
  discardOutlineCandidate(batchId: string): Promise<OutlineCandidateBatchRecord>;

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
  let candidate = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(candidate);
  if (fenced?.[1] !== undefined) candidate = fenced[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) candidate = candidate.slice(start, end + 1);
  const parsed: unknown = JSON.parse(candidate);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('模型输出不是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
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
  const buildOutlineCandidateContext = async (input: {
    readonly workId: string;
    readonly level: OutlineLevel;
    readonly prompt: string;
    readonly refIds: readonly string[];
    readonly parent: OutlineDetailRecord | null;
  }): Promise<{
    readonly referenceDigest: string;
    readonly referenceExcerpts: string;
    readonly parentOutline: string;
    readonly chapterCount: number;
    readonly archiveIds: readonly string[];
    readonly passageRefIds: readonly string[];
  }> => {
    const store = requireStore();
    const [refs, archives] = await Promise.all([
      store.listRefs(input.workId),
      store.listLatestArchives(input.workId).catch(() => [] as const),
    ]);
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

    return {
      referenceDigest: buildReferenceDigest(digestInputs, OUTLINE_REFERENCE_DIGEST_MAX_CHARS),
      referenceExcerpts: buildReferenceExcerpts(excerpts, OUTLINE_REFERENCE_EXCERPTS_MAX_CHARS),
      parentOutline: buildParentOutlineText(input.parent),
      chapterCount: resolveCandidateChapterCount(input.level, input.parent),
      archiveIds: selectedArchives.map((archive) => archive.id),
      passageRefIds,
    };
  };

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
          wordTarget: 3000,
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
  };

  /**
   * 解析模型并**连同采样旋钮一起返回**：采样取自该任务路由的 `params_json`
   * （`think` 缺省 `off`，因为网关只读正文增量，见 `resolveChatSampling`）。
   * 每个调用点自己去查路由会漏（大纲候选就是漏了这份，三份候选全部拿到空正文）。
   */
  async function gatewayFor(
    kind: GatewayKind,
  ): Promise<{ readonly gateway: ChatGateway; readonly sampling: ChatSampling; readonly baseUrl: string | null } | null> {
    const taskType = kind === 'archive' ? 'summary' : 'outline';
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

  const jobs = new Set<Promise<void>>();
  function track(job: Promise<void>): void {
    const guarded = job.catch((error: unknown) => {
      logger.error('后台任务异常', { err: errorMessageOf(error) });
    });
    jobs.add(guarded);
    void guarded.finally(() => jobs.delete(guarded));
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
    await tasks.start(taskId);
    if (unitKey !== null) {
      if ((await tasks.getStep(taskId, unitKey)) === null) {
        await tasks.addStep({ taskId, unitKey });
      }
      await tasks.startStep(taskId, unitKey);
    }
    try {
      await run();
      if (unitKey !== null) {
        await requireExecutor().query(
          `UPDATE task_steps SET status = 'done', finished_at = now(), updated_at = now()
            WHERE task_id = $1 AND unit_key = $2`,
          [taskId, unitKey],
        );
      }
      // 取消的任务不盖章完成：状态机里 `cancelled` 不是 `running` 的后继，
      // `tasks.complete()` 会抛冲突并被 `failTask` 误写成 failed——作者看到的就成了「失败」而不是「我取消的」。
      if ((await tasks.getById(taskId).catch(() => null))?.status !== 'cancelled') {
        await tasks.complete(taskId);
      }
    } catch (error) {
      await failTask(taskId, unitKey, error);
    }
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
    wordCountCached: number;
    chapterCountCached: number;
    targetLength: number | null;
  }): Record<string, unknown> {
    const percent =
      work.targetLength === null || work.targetLength <= 0
        ? null
        : Math.min(100, Math.round((work.wordCountCached / work.targetLength) * 1000) / 10);
    return {
      wordCount: work.wordCountCached,
      chapterCount: work.chapterCountCached,
      targetLength: work.targetLength,
      percent,
    };
  }

  return {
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
      const allowed = new Set(['title', 'genre', 'targetLength', 'pov', 'status']);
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
      const work = await store.getWork(id);
      if (work === null) throw notFoundError(`作品 ${id} 不存在`);
      return store.setWorkArchived(id, archived);
    },

    async deleteWork(id, confirm, rowVersion) {
      if (confirm !== '删除') throw validationError('删除作品需要 body.confirm = "删除"');
      if (!Number.isInteger(rowVersion) || rowVersion < 0) {
        throw validationError('row_version 必传且必须是非负整数');
      }
      const store = requireStore();
      const work = await store.getWork(id);
      if (work === null) throw notFoundError(`作品 ${id} 不存在`);
      const backup =
        options.backup ??
        (async (workId: string): Promise<void> => {
          await dumpDatabase({
            databaseUrl: config.databaseUrl,
            outDir: join(config.dataDir, 'backups'),
            kind: 'pre_delete',
            label: `work-${workId}`,
          });
        });
      try {
        await backup(id);
      } catch (error) {
        logger.error('删除前备份失败，已中止删除', { workId: id, err: errorMessageOf(error) });
        throw new ApiError(500, 'E_INTERNAL', '删除前自动备份失败，已中止删除（作品未删除）');
      }
      const result = await store.softDeleteWork(id, rowVersion);
      for (const file of result.refFiles) {
        await unlink(file).catch(() => undefined);
      }
      if (options.onWorkDeleted !== undefined) {
        await options.onWorkDeleted(id).catch((error: unknown) => {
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
      if (patch.embeddingMode !== undefined) {
        if (!['local', 'remote'].includes(String(patch.embeddingMode))) {
          throw validationError('embeddingMode 必须是 local/remote');
        }
        clean.embeddingMode = patch.embeddingMode;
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
          const outcome = await importReferenceBook(
            { refs: repos.refs, uow: repos.uow },
            {
              workId,
              filePath: ref.filePath,
              refId,
              ...(ref.title === '' ? {} : { title: ref.title }),
            },
          );
          if (!outcome.ok) {
            await repos.refs.markFailed(refId, outcome.code, outcome.message);
            throw new Error(`${outcome.code}: ${outcome.message}`);
          }
          if (outcome.wordCount > MAX_REF_WORDS) {
            await repos.refs.markFailed(
              refId,
              'E_REF_TOO_LARGE',
              `单本超过 ${String(MAX_REF_WORDS)} 字（当前 ${String(outcome.wordCount)} 字）`,
            );
            throw new Error(`E_LIMIT_EXCEEDED: 单本超过 ${String(MAX_REF_WORDS)} 字`);
          }
          const provider = await resolveEmbedding();
          if (provider === null) {
            // 不静默：书标成 ready 但库里没有它的向量，后续检索只能走词法+实体
            logger.warn(`参考书 ${refId} 解析完成但未生成向量（无可用嵌入模型或维度不符）`);
          } else if (pool !== null) {
            try {
              const embedded = await embedRefChunks(asSqlDb(pool), {
                refId,
                provider,
                batchSize: 64,
                concurrency: 4,
              });
              if (embedded.tokensIn > 0) {
                await repos.usage
                  .record({
                    workId,
                    role: 'embedding',
                    tokensIn: embedded.tokensIn,
                    tokensOut: 0,
                    costMicro: 0n,
                  })
                  .catch(() => undefined);
              }
            } catch (error) {
              // 解析本身成功但向量失败：不能把书留在 ready —— 否则 UI 显示可用，
              // 检索却静默降级成词法+实体。标 failed 让人能看见并重试解析。
              await repos.refs
                .markFailed(
                  refId,
                  'E_REF_EMBED_FAILED',
                  `解析完成但向量生成失败：${(error as Error).message}`,
                )
                .catch(() => undefined);
              throw error;
            }
          }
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
                ? `SELECT $1::uuid AS ref_id, c.chapter_no, c.title, v.body
                     FROM chapters c
                     JOIN chapter_versions v ON v.id = c.current_version_id
                    WHERE c.work_id = $1 AND c.deleted_at IS NULL
                    ORDER BY c.chapter_no
                    LIMIT $2`
                : `SELECT $1::uuid AS ref_id, c.chapter_no, c.title, v.body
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

      await prepareTask(workId, 'archive_extract');
      const task = await repos.tasks.create({
        workId,
        type: 'archive_extract',
        totalUnits: chapterRows.rows.length,
        payload: {
          workId,
          chapters: chapterRows.rows.length,
          source,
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
            const parked = await parkOllamaEmbedding({
              embeddingBaseUrl: embeddingConfig.baseUrl,
              model: embeddingConfig.modelName ?? '',
            });
            logger.info(`档案抽取开始前让嵌入让位：${parked.note}`, { workId, taskId: task.id });
          }
          try {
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
            // reference 一本一档；own 只有一组（用 workId 作分组键）
            const groups = source === 'own' ? [workId] : participating;
            for (const groupId of groups) {
              const rows = chapterRows.rows.filter((row) => row.ref_id === groupId);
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
              });

              const extraction = result.extraction;
              // 续跑只抽剩余章节：新档案必须与「本次 run 已产出的上一版」合并，
              // 否则续跑会把前几批的人物/世界观冲掉（档案版本是增量，不是重放）。
              const previous =
                resume === null
                  ? null
                  : await store.getLatestArchive(
                      workId,
                      source === 'reference' ? groupId : null,
                    );
              const baseExtraction =
                previous !== null &&
                resumeStartedAt !== null &&
                previous.createdAt.getTime() >= resumeStartedAt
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
        batchChapters: chapterRows.rows.length,
        source,
        resumed: resume !== null,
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
        run: run as unknown as Record<string, unknown>,
        source,
        remainingChapters: Math.max(0, run.totalChapters - terminal),
      };
    },

    async getExtractionRun(runId) {
      const run = await requireStore().getExtractionRun(runId);
      if (run === null) throw notFoundError(`抽取运行 ${runId} 不存在`);
      return {
        run: run.run as unknown as Record<string, unknown>,
        steps: run.steps as unknown as readonly Record<string, unknown>[],
      };
    },

    async listEntityProposals(workId) {
      const items = await requireStore().listEntityProposals(workId, 'pending');
      return { items: items as unknown as readonly Record<string, unknown>[] };
    },

    async decideEntityProposal(id, decision, patch = {}) {
      const result = await requireStore().decideEntityProposal(id, decision, patch);
      return result as unknown as Record<string, unknown>;
    },

    async decideEntityProposals(ids, decision) {
      const result = await requireStore().decideEntityProposals(ids, decision);
      return result as unknown as Record<string, unknown>;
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
          const result = await gateway.streamChat({
            messages: [
              { role: 'system', content: systemContent },
              {
                role: 'user',
                content: `作品：${work.title}；层级：${input.level}；父大纲：${input.baseOn ?? '自动取已确认上级'}`,
              },
            ],
            temperature: 0.4,
            sampling,
          });
          const parsed = parseJsonObject(result.text);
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
                  ...(typeof item.wordTarget === 'number' ? { wordTarget: item.wordTarget } : {}),
                }))
            : [];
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
      return store.confirmOutline(id);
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
          });
          const angles = pickOutlineAngles(count);
          const candidates: OutlineCandidate[] = [];
          const failures: string[] = [];
          const maxTokens = candidateMaxTokens(level, 32_000);
          for (const [index, angle] of angles.entries()) {
            try {
              const systemContent = renderTemplate(
                template.content,
                {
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
                },
                { strict: false },
              );
              const result = await gateway.streamChat({
                messages: [
                  { role: 'system', content: systemContent },
                  {
                    role: 'user',
                    content: `请生成第 ${String(index + 1)}/${String(angles.length)} 个候选（${angle.label}）。只输出 JSON。`,
                  },
                ],
                temperature: Math.min(0.6 + index * 0.08, 0.9),
                maxTokens,
                sampling,
              });
              const parsed = parseOutlineCandidateOutput(result.text);
              const invalid = validateOutlineCandidate(level, parsed.payload, parsed.chapters);
              if (invalid !== null) throw new Error(invalid);
              candidates.push({
                ordinal: candidates.length + 1,
                angle: angle.label,
                angleDirective: angle.directive,
                payload: parsed.payload,
                chapters: parsed.chapters,
              });
              await store.updateOutlineCandidateBatch(batch.id, { candidates });
            } catch (error) {
              failures.push(`${angle.label}：${errorMessageOf(error)}`);
            }
          }
          if (candidates.length === 0) {
            throw new Error(`候选生成全部失败：${failures.join('；')}`);
          }
          await store.updateOutlineCandidateBatch(batch.id, {
            candidates,
            source: {
              ...batch.source,
              generated: candidates.length,
              failures,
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
        },
      });
      const task = await repos.tasks.create({
        workId: base.workId,
        type: 'outline_refine_generate',
        totalUnits: 1,
        payload: { batchId: batch.id, outlineId: base.id, mode, refIds },
      });
      await store.updateOutlineCandidateBatch(batch.id, { taskId: task.id });

      track(
        executeTask(task.id, null, async () => {
          const context = await buildOutlineCandidateContext({
            workId: base.workId,
            level: base.level,
            prompt: feedback === '' ? modeLabel : feedback,
            refIds,
            parent,
          });
          const systemContent = renderTemplate(
            template.content,
            {
              workTitle: work.title,
              level: base.level,
              mode: modeLabel,
              modeDirective,
              feedback: feedback === '' ? '（无具体建议，按模式补全缺失字段）' : feedback,
              currentOutline: buildCurrentOutlineText(base),
              referenceDigest: context.referenceDigest,
              referenceExcerpts: context.referenceExcerpts,
              parentOutline: context.parentOutline,
            },
            { strict: false },
          );
          const result = await gateway.streamChat({
            messages: [
              { role: 'system', content: systemContent },
              { role: 'user', content: `请按「${modeLabel}」输出完整修订稿。只输出 JSON。` },
            ],
            temperature: 0.35,
            maxTokens: candidateMaxTokens(base.level, 32_000),
            sampling,
          });
          const parsed = parseOutlineCandidateOutput(result.text);
          const invalid = validateOutlineCandidate(base.level, parsed.payload, parsed.chapters, {
            minL2Chapters: 1,
          });
          if (invalid !== null) throw new Error(invalid);
          const candidate: OutlineCandidate = {
            ordinal: 1,
            angle: modeLabel,
            angleDirective: modeDirective,
            payload: parsed.payload,
            chapters: parsed.chapters,
          };
          await store.updateOutlineCandidateBatch(batch.id, {
            candidates: [candidate],
            source: {
              ...batch.source,
              warnings: parsed.warnings,
              archiveIds: context.archiveIds,
              passageRefIds: context.passageRefIds,
            },
          });
        }),
      );
      return { batchId: batch.id, taskId: task.id };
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
          });
          const systemContent = renderTemplate(
            template.content,
            {
              workTitle: work.title,
              sourceLevel: source.level,
              targetLevel,
              feedback: feedback === '' ? '（无补充建议，按上级大纲自然展开）' : feedback,
              sourceOutline: buildCurrentOutlineText(source),
              referenceDigest: context.referenceDigest,
              referenceExcerpts: context.referenceExcerpts,
              chapterCount: context.chapterCount,
            },
            { strict: false },
          );
          const result = await gateway.streamChat({
            messages: [
              { role: 'system', content: systemContent },
              { role: 'user', content: `请把 ${source.level} 大纲展开为 ${targetLabel}。只输出 JSON。` },
            ],
            temperature: 0.5,
            maxTokens: candidateMaxTokens(targetLevel, 32_000),
            sampling,
          });
          const parsed = parseOutlineCandidateOutput(result.text);
          const invalid = validateOutlineCandidate(targetLevel, parsed.payload, parsed.chapters, {
            minL2Chapters: 3,
          });
          if (invalid !== null) throw new Error(invalid);
          const candidate: OutlineCandidate = {
            ordinal: 1,
            angle: `展开到 ${targetLabel}`,
            angleDirective: '按上级大纲与补充建议展开',
            payload: parsed.payload,
            chapters: parsed.chapters,
          };
          await store.updateOutlineCandidateBatch(batch.id, {
            candidates: [candidate],
            source: {
              ...batch.source,
              warnings: parsed.warnings,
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
      return created as unknown as Record<string, unknown>;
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
      return { items: items as unknown as readonly Record<string, unknown>[] };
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
      return result as unknown as Record<string, unknown>;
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
      const result = await gateway.streamChat({
        messages: [
          {
            role: 'system',
            content:
              '你是小说创作需求澄清助手。只输出 JSON：{"questions":[最多3条]} 或 {"proposal":{"logline","coreConflict","protagonist","pacing","lengthTarget","referenceStrategy"}}。单轮问题不超过 3 条。',
          },
          ...messages.map((message) => ({ role: message.role, content: message.content })),
        ],
        temperature: 0.5,
        sampling,
      });
      const parsed = parseJsonObject(result.text);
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
        ...stored,
      };
    },

    async putAppSettings(patch) {
      if (Object.keys(patch).length === 0) throw validationError('settings 不能为空');
      if (patch.exfiltrationAck !== undefined && typeof patch.exfiltrationAck !== 'boolean') {
        throw validationError('exfiltrationAck 必须是布尔值');
      }
      const store = requireStore();
      const stored = await store.putAppSettings(patch);
      return {
        exfiltrationAck: false,
        'backup.encrypt': false,
        ...stored,
      };
    },

    async testModel(input) {
      const baseUrl = input.baseUrl.trim().replace(/\/+$/u, '');
      const model = input.model.trim();
      const key = input.key.trim();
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
      const rawBaseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/u, '') : '';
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

      const key = typeof input.key === 'string' ? input.key.trim() : '';
      if (key !== '') {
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
}
