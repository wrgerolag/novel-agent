/**
 * 章节 / 版本 / 生成 / SSE 运行时（S1-API-02）。
 *
 * 生成链路复用 AI-07 的 generateChapter（上下文→提示词→网关→校验→章边界事务），
 * 本层负责：门禁（出域确认 + L2 已确认）、幂等（EX-15）、任务状态、SSE 帧。
 */
'use strict';

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createFakeGateway,
  createFailoverGateway,
  createHashEmbeddingProvider,
  computeCostMicro,
  constraintBundleSections,
  normalizePipelineConfig,
  runLlmConsistencyCheck,
  LLM_CHECK_DETECTOR_VERSION,
  runStyleRevision,
  AI_STYLE_VERSION,
  computeAiStyleReport,
  computeStyleMetrics,
  quickStyleSignals,
  detectProofreadIssues,
  generateChapter,
  learnPetPhrases,
  priceRuleFromRow,
  type AiStyleCalibration,
  type AiStyleReport,
  type ChatGateway,
  type EmbeddingProvider,
  type FailoverCandidate,
  type PriceRule,
  type RerankProvider,
} from '@novel/ai-engine';
import {
  createAuthoringStore,
  createChapterStore,
  createPromptStore,
  createRepositories,
  type AuthoringStore,
  type ChapterBatchUnit,
  type ChapterStore,
  type GenerationDetailRecord,
  type KeyVault,
  type PgPool,
  type PromptLayerCode,
  type PromptStore,
  type PromptVersionRecord,
  type RepositorySet,
  type StyleFindingRecord,
  type TaskSummaryRecord,
} from '@novel/storage';
import { estimateOutputTokensForChars, normalizeSampling, resolveContextWindow, resolveTokenRatio, BATCH_ADOPT_MAX, CHAPTER_WORD_TARGET_DEFAULT, normalizeChapterWordTarget, type ModelTaskType } from '@novel/shared-types';

import {
  L4_CONTINUATION_TEMPLATE_V2,
  L4_SUGGEST_TEMPLATES,
  negativeListForWorkSetting,
  renderNegativeListByWorkSetting,
  renderTemplate,
  resolveStrengthProfile,
  selectSamplesByStrength,
  sha256Hex,
  strengthFromWorkSetting,
  structureInstructionFor,
  type SuggestMode,
} from '@novel/prompt-kit';
import { isLocalChatBaseUrl, parkOllamaEmbedding } from '@novel/ai-engine';
import { createResourceScheduler, type ResourceLease } from '../tasks/resource-scheduler';
import {
  computeFusionEffect,
  describeRoles,
  fusionDirectiveFor,
  orderArchivesForSamples,
  orderByFusionWeight,
  sampleRefOrder,
} from './fusion-effect';
import { ApiError, notFoundError, validationError } from '../api/errors';
import { budgetView, createBudgetGuard, type BudgetGuard } from '../budget/guard';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { resolveChatCandidates, resolveEmbeddingModel } from '../models/resolver';
import { resolveEmbeddingProvider } from '../models/embedding-factory';
import { resolveRerank } from '../models/rerank-factory';
import { normalizeRerankCandidateLimit } from '../models/rerank-config';
import {
  createPipelineRuntime,
  type MemoryFileAdapter,
  type PipelineRuntime,
} from './pipeline';
import { outlineRecallTerms, REFERENCE_MAX_ITEMS } from './ref-recall';
import { buildRuleContext } from './rule-context';
import { createTaskHeartbeat } from '../tasks/heartbeat';
import { loadReferenceCatalog, recallReferencesWithPlan } from './ref-planning';
import { buildStyleSamples } from './ref-samples';
import {
  batchStopFor,
  missingOutlineChapters,
  planBatchChapters,
  remainingBatchChapterNos,
} from './batch-chapters';
import { recallOwnPassages } from './own-recall';
import { createGenerationHub, type GenerationHub } from './sse-hub';

const WORD_TARGET = CHAPTER_WORD_TARGET_DEFAULT;
const FAKE_CHAPTER_TEXT =
  '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉。她记得这封信的字迹，却记不起写信的人。\n\n'.repeat(45);

export interface ChapterRuntimeOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly pool: PgPool | null;
  /** 每次生成取一个新网关（测试可注入慢速 FakeGateway）。返回 null = 未配置模型。 */
  readonly gatewayFactory?: () => ChatGateway | null;
  readonly store?: ChapterStore;
  readonly authoringStore?: AuthoringStore;
  /** KeyVault（S2-API-01）：无 gatewayFactory 时按 model_configs 选模型并解 Key。 */
  readonly vault?: KeyVault;
  readonly hub?: GenerationHub;
  /** 预算闸门（测试可注入替身；默认按 pool 构造）。 */
  readonly budgetGuard?: BudgetGuard;
  /** 记忆官单次成本上限（微元，默认 0.30 元；AI-06 使用）。 */
  readonly memoryCostCapMicro?: bigint;
  /** 候选模型工厂（测试注入多模型故障切换；生产走 resolver）。 */
  readonly candidateFactory?: () => readonly FailoverCandidate[] | null;
  /** 故障切换重试间隔（测试设 0 免等待）。 */
  readonly failoverRetryDelayMs?: number;
  /** 测试注入：记忆官网关（S2-AI-06）。 */
  readonly memoryGatewayFactory?: () => ChatGateway | null;
  /** 测试注入：巡检官网关。 */
  readonly auditorGatewayFactory?: () => ChatGateway | null;
  /** 记忆文件适配器（厂商 file-id 上传/删除）。 */
  readonly fileAdapter?: MemoryFileAdapter;
  /** 提示词版本库（S2-AI-02；缺省按 pool 构造）。 */
  readonly promptStore?: PromptStore;
  /** 单章语义校验网关（S2-AI-03）：不注入 = 不跑 LLM 层（测试默认 0 网络）。 */
  readonly llmCheckerGatewayFactory?: () => ChatGateway | null | Promise<ChatGateway | null>;
  /** 文风修订网关（S2-AI-04）：不注入 = 修订接口 503（测试可注入 Fake）。 */
  readonly reviserGatewayFactory?: () => ChatGateway | null | Promise<ChatGateway | null>;
  /** 续写网关（批次 7 补 3.3）：走 writer 任务路由；不注入 = 续写接口 503。 */
  readonly continuationGatewayFactory?: () => ChatGateway | null | Promise<ChatGateway | null>;
  /** AI 文风风险校准包（S3-AI-02）：缺省读 `dataDir/style/calibration-v1.json`。 */
  readonly aiStyleCalibrationProvider?: () => AiStyleCalibration | null;
  /** 嵌入提供方（生成期参考书召回用）：不注入 = 按 `model_configs` 解析；无可用模型则检索降级为词法+实体。 */
  readonly embedding?: EmbeddingProvider;
  /** 重排器（召回 50 → 重排 → top-12）：不注入 = 按 `model_configs` 中 `kind='rerank'` 解析；无配置则不重排。 */
  readonly rerank?: RerankProvider;
  /** 注入重排器时的候选数（12–100，缺省 50）；从模型配置装配时以 `capabilities.candidateLimit` 为准。 */
  readonly rerankCandidateLimit?: number;
  /**
   * 检索规划网关（A+B 的 B 层）：不注入 = 按 `memory_extract` 路由解析；返回 null = 跳过规划。
   * 测试注入假网关即可断言「规划意图真的变成了检索」。
   */
  readonly plannerGatewayFactory?: () => ChatGateway | null | Promise<ChatGateway | null>;
}

export interface StartGenerationResult {
  readonly generationId: string;
  readonly taskId: string;
  readonly deduped: boolean;
}

export interface ChapterRuntime {
  readonly store: ChapterStore | null;
  readonly hub: GenerationHub;

  listChapters(workId: string, input: { cursor?: string; limit?: number; volumeNo?: number; status?: string }): Promise<{
    items: readonly unknown[];
    volumes: readonly { volumeNo: number; chapterCount: number }[];
    nextCursor: string | null;
  }>;
  getChapter(id: string): Promise<Record<string, unknown>>;
  createChapter(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateChapter(id: string, rowVersion: number, patch: Record<string, unknown>): Promise<Record<string, unknown>>;

  saveVersion(chapterId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  listVersions(chapterId: string): Promise<Record<string, unknown>>;
  getVersion(id: string): Promise<Record<string, unknown>>;
  rollback(chapterId: string, versionId: string): Promise<Record<string, unknown>>;
  adopt(chapterId: string, versionId?: string): Promise<Record<string, unknown>>;
  /** 一键定稿多章草稿：同一事务，任一章不可采纳就整批 409，绝不「点 5 章实际定了 3 章」。 */
  adoptChapters(workId: string, chapterIds: readonly string[]): Promise<Record<string, unknown>>;

  /** 待合并修订稿（PRD FR-08）。 */
  listPendingRevisions(chapterId: string): Promise<Record<string, unknown>>;
  mergeRevision(chapterId: string, versionId: string, input: { body: string; rowVersion?: number }): Promise<Record<string, unknown>>;
  discardRevision(chapterId: string, versionId: string): Promise<Record<string, unknown>>;

  /** 审稿清单不可变快照（PRD FR-07）。 */
  createReviewSnapshot(chapterId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  listReviewSnapshots(chapterId: string): Promise<Record<string, unknown>>;

  /** 恢复候选（PRD FR-16）。 */
  listRecoveryCandidates(workId: string): Promise<Record<string, unknown>>;
  resolveRecoveryCandidate(id: string, action: 'resume' | 'discard'): Promise<Record<string, unknown>>;

  startGeneration(chapterId: string, input: {
    autonomy?: string;
    idempotencyKey?: string;
    /** A/B 用：覆盖指定层的提示词版本（S2-AI-02）。 */
    promptOverrides?: Partial<Record<PromptLayerCode, string>>;
  }): Promise<StartGenerationResult>;
  /**
   * 批量串行生成（PRD FR-06.8）：章号连续或断档处已有正文、每章有章纲。
   *
   * 一条 `chapter_write_batch` 任务挂着全部章，所以「暂停=当前章写完后生效」
   * 「取消=阻止下一章开始」都落在同一个游标上，而不是十张互不相干的任务。
   * `autoAudit` 生效时（含 false=显式关闭），批量期间巡检节奏由 runBatch 统一接管。
   */
  startBatchGeneration(
    workId: string,
    input: {
      chapterNos: readonly number[];
      autonomy?: string;
      idempotencyKey?: string;
      /** true=批量期间定期巡检并对问题章自动出待合并修订稿；false=批量期间不巡检；缺省=沿用章内按频率巡检。 */
      autoAudit?: boolean;
      /** 巡检间隔（每 N 章），默认 5。 */
      auditEvery?: number;
    },
  ): Promise<{
    readonly taskId: string;
    readonly queued: readonly { readonly chapterNo: number; readonly generationId: string }[];
    readonly deduped: boolean;
  }>;
  regenerate(chapterId: string): Promise<StartGenerationResult>;
  getGeneration(id: string): Promise<GenerationDetailRecord>;
  /**
   * #68 本章最近一次主笔生成的「发送清单」（架构 §8.1：manifest 即发送清单）。
   *
   * 只读，不重算：作者想知道「这次到底把什么发出去了、预算吃了多少、裁了谁」，
   * 数据早已在 `generations.context_manifest_json`，缺的是取回来的入口。
   */
  getChapterContext(chapterId: string): Promise<{
    readonly generation: {
      readonly id: string;
      readonly status: string;
      readonly createdAt: string;
      readonly promptBundleHash: string | null;
      readonly cachePrefixHash: string | null;
      readonly constraintBundleHash: string | null;
      readonly tokensIn: number;
      readonly tokensOut: number;
      readonly costMicro: string;
    } | null;
    readonly manifest: Record<string, unknown> | null;
  }>;
  listTasks(input: { workId?: string; status?: string; cursor?: string; limit?: number }): Promise<Record<string, unknown>>;
  getTask(id: string): Promise<Record<string, unknown>>;
  controlTask(
    id: string,
    action: 'pause' | 'resume' | 'cancel' | 'retry' | 'rollback',
    input?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;

  /** 预算（S2-API-02）：读写作品预算与当前用量。 */
  getBudget(workId: string): Promise<Record<string, unknown>>;
  putBudget(workId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 用量聚合（成本看板数据源；按角色/模型拆分，与预算同一算法）。 */
  getUsage(workId: string, range?: { from?: Date; to?: Date }): Promise<Record<string, unknown>>;
  /** 统计看板（S2-UI-01）：7 项指标 = 内容/耗时/文风 + 用量快照（同源）。 */
  getStats(
    workId: string,
    input: { volumeNo?: number; from?: Date; to?: Date },
  ): Promise<Record<string, unknown>>;
  /** 写作日报（批次 2.4）：今日净增字数 / 连续天数，复用 chapter_versions 聚合。 */
  getWritingDaily(workId: string, input?: { days?: number }): Promise<Record<string, unknown>>;
  /** 过程仪表（批次 4）：时速/卡文/修改率/完稿预测原料。 */
  getProcessMetrics(
    workId: string,
    input?: { days?: number; volumeNo?: number },
  ): Promise<Record<string, unknown>>;
  /** 局部建议（批次 5）：选区 → 2/3 条候选，不入版本、不建 generation。 */
  suggestSegment(
    chapterId: string,
    input: { mode?: string; selection: string; context?: string },
  ): Promise<Record<string, unknown>>;
  /** 确定性校对（批次 6.1）：零 token，结果写 style_findings。 */
  runProofread(chapterId: string): Promise<Record<string, unknown>>;
  /** 全文受控替换（批次 6.2）：先预览命中，再按 span 逐处确认应用。 */
  previewReplacements(
    chapterId: string,
    input: { query?: string; limit?: number },
  ): Promise<Record<string, unknown>>;
  applyReplacements(
    chapterId: string,
    input: { query?: string; replacement?: string; spans?: unknown },
  ): Promise<Record<string, unknown>>;
  /** 设定实体 → 章节反查（批次 6.4）：只读影响面，不触发重算。 */
  getEntityImpact(workId: string, input?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 6.4 补漏：把反查到的章节标为待复核（用户触发，不改正文）。 */
  markEntityImpactStale(workId: string, input?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 续写（3.3 消费端）：前情/改变/下一拍/结尾 + 字数，结果不入版本。 */
  continueScene(chapterId: string, input?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 通读模式（批次 7.2）：按章号分页取当前版本正文。 */
  getManuscript(
    workId: string,
    input?: { fromChapterNo?: number; limit?: number },
  ): Promise<Record<string, unknown>>;

  /** 多模型流水线（S2-AI-06；FR-22）：三角色绑定、记忆频率、巡检开关。 */
  getPipeline(workId: string): Promise<Record<string, unknown>>;
  putPipeline(workId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 记忆文件登记（file-id 脱敏 / hash / stale / orphan）。 */
  getMemoryFile(workId: string): Promise<Record<string, unknown>>;
  /** 刷新记忆文件（S2-API-03）：异步上传全书；同 contentHash 30s 内幂等。 */
  refreshMemoryFile(workId: string): Promise<Record<string, unknown>>;
  /** 删除记忆文件：失败 502 E_MEMORY_FILE_FAILED（本地 active 登记仍清空）。 */
  deleteMemoryFile(workId: string): Promise<Record<string, unknown>>;
  /** 删除作品钩子：尽力清远端，失败登记 orphan（不抛）。 */
  cleanupWorkMemory(workId: string): Promise<void>;
  /** 手动触发全书巡检（force=true 忽略频率；同步返回结果，保留给内部调用）。 */
  runAudit(workId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 创建巡检任务（S2-API-03；异步）。 */
  startAudit(workId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 巡检运行详情：问题 + constraintBundleHash + crossChapterRefs。 */
  getAudit(workId: string, auditId: string): Promise<Record<string, unknown>>;
  /** 一致性问题（可按 detector 过滤，`fullbook_llm` = 巡检产出）。
   *  S2-AI-03：忽略必须给 reason；支持撤销与人工判定导入。 */
  listConsistencyIssues(workId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  runConsistencyCheck(chapterId: string): Promise<Record<string, unknown>>;
  /** 文风自动修订 / 仿写优化（FR-08 / FR-12.5）：产出待合并版本，逐章确认。 */
  reviseChapterStyle(chapterId: string, input?: Record<string, unknown>): Promise<Record<string, unknown>>;
  listStyleRevisions(chapterId: string): Promise<Record<string, unknown>>;
  /** AI 文风风险（S3-AI-02；FR-23）：异步旁路诊断，只提示不拦截。 */
  runAiStyleCheck(chapterId: string): Promise<Record<string, unknown>>;
  getAiStyleReport(chapterId: string): Promise<Record<string, unknown>>;
  /** 文风风险审查项与反馈（S3-AI-03；#63）：列表 / 趋势 / 忽略 / 判定回流。 */
  listStyleFindings(workId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  getStyleFindingTrend(workId: string): Promise<Record<string, unknown>>;
  updateStyleFinding(id: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  ignoreConsistencyIssue(id: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  reopenConsistencyIssue(id: string): Promise<Record<string, unknown>>;
  importConsistencyCalibration(workId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;

  /** 提示词版本库（S2-AI-02）：模板/版本/回滚/校准/A-B。 */
  listPrompts(workId: string): Promise<Record<string, unknown>>;
  createPromptVersion(templateId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  rollbackPrompt(templateId: string, versionId: string): Promise<Record<string, unknown>>;
  listCalibrations(modelId: string): Promise<Record<string, unknown>>;
  putCalibration(modelId: string, layer: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  startAbTest(chapterId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  getAbTest(id: string): Promise<Record<string, unknown>>;
  chooseAbTest(id: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;

  drain(): Promise<void>;
}

const SUGGEST_MODES: readonly SuggestMode[] = ['next_beats', 'rewrite_dialogue', 'add_action'];

/** 确定性校对的 detector 版本：忽略回流按这个键隔离，整数升级即重算。 */
const PROOFREAD_DETECTOR = 'deterministic-proofread-v1';

function serializeFinding(row: StyleFindingRecord): Record<string, unknown> {
  const suggestion = typeof row.evidence?.right === 'string' ? row.evidence.right : null;
  return {
    id: row.id,
    kind: row.kind,
    severity: row.severity,
    spanStart: row.spanStart,
    spanEnd: row.spanEnd,
    quote: row.quote ?? '',
    suggestion,
    status: row.status,
    detectorVersion: row.detectorVersion,
  };
}

/** 受控替换的命中：给 span 供逐处确认，给 context 供人眼判断。 */
function findReplacementMatches(
  body: string,
  query: string,
  limit: number,
): { start: number; end: number; context: string }[] {
  const out: { start: number; end: number; context: string }[] = [];
  let from = 0;
  while (out.length < limit) {
    const index = body.indexOf(query, from);
    if (index < 0) break;
    out.push({
      start: index,
      end: index + query.length,
      context: body.slice(Math.max(0, index - 24), Math.min(body.length, index + query.length + 24)),
    });
    from = index + query.length;
  }
  return out;
}

/** 局部建议（批次 5）：模型输出优先按 JSON 的 `items` 解，解不动再逐行兜底。 */
function parseSuggestionItems(text: string): string[] {
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const raw = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, unknown>).items
        : null;
    if (Array.isArray(raw)) {
      // 明确给了 items（哪怕是空数组）就以它为准，不再走逐行兜底——
      // 否则空的 {"items":[]} 会被当成一条「建议」原样塞给作家。
      return raw
        .map((item) => {
          if (typeof item === 'string') return item;
          if (typeof item === 'object' && item !== null) {
            const value = (item as Record<string, unknown>).text;
            return typeof value === 'string' ? value : '';
          }
          return '';
        })
        .map((item) => item.trim())
        .filter((item) => item !== '')
        .slice(0, 5);
    }
  } catch {
    // 不是 JSON：走逐行兜底
  }
  return trimmed
    .split('\n')
    .map((line) => line.replace(/^\s*(?:\d+[.、)]|[-*•])\s*/u, '').trim())
    .filter((line) => line !== '')
    .slice(0, 5);
}

/** 预算入参：`limitMicro`（字符串/数字）优先，其次 `limitYuan`；0 = 不设预算。 */
function parseLimitMicro(input: Record<string, unknown>): bigint {
  const rawMicro = input.limitMicro ?? input.limit_micro;
  if (rawMicro !== undefined && rawMicro !== null && rawMicro !== '') {
    const text = typeof rawMicro === 'string' ? rawMicro.trim() : String(rawMicro);
    if (!/^\d{1,15}$/u.test(text)) throw validationError('limitMicro 必须是非负整数（微元）');
    return BigInt(text);
  }
  const rawYuan = input.limitYuan ?? input.limit_yuan;
  if (rawYuan === undefined || rawYuan === null || rawYuan === '') {
    throw validationError('limitMicro 或 limitYuan 必传（0 表示不设预算）');
  }
  const yuan = Number(rawYuan);
  if (!Number.isFinite(yuan) || yuan < 0 || yuan > 1_000_000) {
    throw validationError('limitYuan 必须是 0–1000000 之间的数字');
  }
  return BigInt(Math.round(yuan * 1_000_000));
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'E_TASK_UNIT_FAILED';
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 档案 `archive_style.samples` 是 jsonb（抽取链路写入，形状不完全可控）：只收非空字符串并按序去重。
 * 坏数据不能让整次生成失败，但也不能把「实际没有可用样本」伪装成「有样本」。
 */
function archiveStyleSamples(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const text = entry.trim();
    if (text === '' || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function isRetryable(code: string): boolean {
  // E_EMPTY_BODY 也算可重试：本机思考型模型常「思考有、正文空」，换下一个候选模型往往就能出字。
  return ['E_MODEL_TIMEOUT', 'E_MODEL_5XX', 'E_RATE_LIMIT', 'E_STREAM_TRUNCATED', 'E_EMPTY_BODY'].includes(code);
}

export function createChapterRuntime(options: ChapterRuntimeOptions): ChapterRuntime {
  const { config, logger, pool } = options;
  const store = options.store ?? (pool === null ? null : createChapterStore(pool));
  const authoring =
    options.authoringStore ?? (pool === null ? null : createAuthoringStore(pool));
  const repos: RepositorySet | null = pool === null ? null : createRepositories(pool, { dataDir: config.dataDir });
  const hub = options.hub ?? createGenerationHub();

  /**
   * 在跑任务的心跳（20s 一次，对账阈值 60s 的 1/3）。
   * 一次 35B 长调用实测 30–90s，中间不写心跳就会被运行期对账误判失联并置暂停。
   */
  const heartbeat = createTaskHeartbeat({
    beat: async (taskId) => {
      if (repos === null) return;
      await repos.tasks.heartbeat(taskId);
    },
    onError: (error, taskId) => logger.warn('任务心跳失败（下一拍重试）', { taskId, err: errorMessageOf(error) }),
  });

  /** 本机主笔租约（与 authoring 共用同一套调度器语义）：同刻只放一条生成进模型。 */
  const scheduler = createResourceScheduler({
    parkEmbedding: async () => {
      if (repos === null) return { parked: false, note: '数据库不可用，跳过让位' };
      const resolved = await resolveEmbeddingModel(repos, options.vault ?? null, {
        platformKeys: config.platformKeys,
      }).catch(() => null);
      if (resolved === null) return { parked: false, note: '未配置嵌入模型，无需让位' };
      return parkOllamaEmbedding({
        embeddingBaseUrl: resolved.config.baseUrl,
        model: resolved.config.modelName,
      });
    },
    onEvent: (event) => {
      if (event.level === 'warn') logger.warn(event.message, event.detail);
      else logger.info(event.message, event.detail);
    },
  });

  const jobs = new Set<Promise<void>>();
  function track(job: Promise<void>, taskId?: string): void {
    if (taskId !== undefined) heartbeat.register(taskId);
    const guarded = job.catch((error: unknown) => {
      logger.error('章节生成后台任务异常', { err: errorMessageOf(error) });
    });
    jobs.add(guarded);
    void guarded.finally(() => {
      jobs.delete(guarded);
      if (taskId !== undefined) heartbeat.unregister(taskId);
    });
  }

  function requireStore(): ChapterStore {
    if (store === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：写操作暂不可用（EX-22）', {
        cause: 'connect_failed',
      }, 2);
    }
    return store;
  }

  function requireAuthoring(): AuthoringStore {
    if (authoring === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：写操作暂不可用（EX-22）', {
        cause: 'connect_failed',
      }, 2);
    }
    return authoring;
  }

  function requireRepos(): RepositorySet {
    if (repos === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：写操作暂不可用（EX-22）', {
        cause: 'connect_failed',
      }, 2);
    }
    return repos;
  }

  let promptStoreCache: PromptStore | null = options.promptStore ?? null;

  function requirePrompt(): PromptStore {
    if (promptStoreCache !== null) return promptStoreCache;
    if (pool === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：提示词库不可用');
    promptStoreCache = createPromptStore(pool);
    return promptStoreCache;
  }

  function readAiStyleCalibrationFile(): AiStyleCalibration | null {
    // 两条路径都要认：ops/ai-style.ts 的 --out 默认落在仓库内 bench/style/，
    // 而运行时一直只读 dataDir/style/。历史实现二者不一致，导致「跑了 style:baseline
    // 却仍报 calibration_missing」，FR-23 检测器因此长期恒 skipped。
    const candidates = [
      join(config.dataDir, 'style', 'calibration-v1.json'),
      join(process.cwd(), 'bench', 'style', 'calibration-v1.json'),
    ];
    for (const file of candidates) {
      if (!existsSync(file)) continue;
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<AiStyleCalibration>;
        if (
          parsed.version !== 'ai-style-calibration-v1' ||
          typeof parsed.corpusHash !== 'string' ||
          typeof parsed.sampleCount !== 'number' ||
          parsed.band === undefined ||
          parsed.activeMethod === undefined ||
          parsed.cv === undefined
        ) {
          continue;
        }
        return parsed as AiStyleCalibration;
      } catch {
        // 这一个候选读坏了就试下一个；都不行才回落「缺校准」。
      }
    }
    return null;
  }

  const aiStyleCalibrationProvider = options.aiStyleCalibrationProvider ?? readAiStyleCalibrationFile;

  async function styleNegativePhrases(
    workId: string,
    input: Record<string, unknown> | undefined,
  ): Promise<string[]> {
    if (Array.isArray(input?.negativePhrases)) {
      return (input.negativePhrases as unknown[]).filter(
        (item): item is string => typeof item === 'string' && item.trim() !== '',
      );
    }
    try {
      const layers = await requirePrompt().resolveLayers(workId);
      const content = layers.L5?.content ?? '';
      return [...content.matchAll(/[“"]([^”"]{2,16})[”"]/gu)].map((match) => match[1] as string);
    } catch {
      return [];
    }
  }

  let pipelineCache: PipelineRuntime | null = null;

  function requirePipeline(): PipelineRuntime {
    if (pipelineCache !== null) return pipelineCache;
    pipelineCache = createPipelineRuntime({
      config,
      logger,
      pool,
      ...(store === null ? {} : { store }),
      ...(authoring === null ? {} : { authoringStore: authoring }),
      ...(options.vault === undefined ? {} : { vault: options.vault }),
      ...(options.memoryGatewayFactory === undefined
        ? {}
        : { memoryGatewayFactory: options.memoryGatewayFactory }),
      ...(options.auditorGatewayFactory === undefined
        ? {}
        : { auditorGatewayFactory: options.auditorGatewayFactory }),
      ...(options.fileAdapter === undefined ? {} : { fileAdapter: options.fileAdapter }),
    });
    return pipelineCache;
  }

  let guardCache: BudgetGuard | null = null;

  function requireBudget(): BudgetGuard {
    if (guardCache !== null) return guardCache;
    const injected = options.budgetGuard;
    if (injected !== undefined) {
      guardCache = injected;
      return injected;
    }
    if (pool === null) {
      throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：预算不可判定');
    }
    guardCache = createBudgetGuard({
      repos: requireRepos(),
      pool,
      logger,
      ...(options.memoryCostCapMicro === undefined
        ? {}
        : { memoryCostCapMicro: options.memoryCostCapMicro }),
    });
    return guardCache;
  }

  async function gatewayForGeneration(): Promise<{
    candidates: readonly FailoverCandidate[];
    prices: ReadonlyMap<string, PriceRule | null>;
    primaryModelId: string | null;
    primaryMode: 'byok' | 'platform';
    primaryModelName: string | null;
  }> {
    if (options.candidateFactory !== undefined) {
      const injected = options.candidateFactory();
      if (injected === null || injected.length === 0) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法生成章节', {
          actionUrl: '/settings/models',
        });
      }
      const first = injected[0]!;
      return {
        candidates: injected,
        prices: new Map(),
        primaryModelId: first.modelId,
        primaryMode: first.mode ?? 'byok',
        primaryModelName: first.modelName,
      };
    }
    if (options.gatewayFactory !== undefined) {
      const injected = options.gatewayFactory();
      if (injected === null) {
        throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法生成章节', {
          actionUrl: '/settings/models',
        });
      }
      return {
        candidates: [
          { gateway: injected, modelId: null, modelName: injected.model, mode: 'byok' },
        ],
        prices: new Map(),
        primaryModelId: null,
        primaryMode: 'byok',
        primaryModelName: injected.model,
      };
    }
    if (config.fakeModel) {
      const gateway = createFakeGateway([{ text: FAKE_CHAPTER_TEXT }]);
      return {
        candidates: [{ gateway, modelId: null, modelName: gateway.model, mode: 'byok' }],
        prices: new Map(),
        primaryModelId: null,
        primaryMode: 'byok',
        primaryModelName: gateway.model,
      };
    }
    const repos = requireRepos();
    // S2-API-02/01：按「主笔」任务路由取**候选列表**（主 → 备 → 兜底），故障切换直接用。
    const resolved = await resolveChatCandidates(repos, options.vault ?? null, {
      taskType: 'writer',
      platformKeys: config.platformKeys,
    });
    if (resolved.length === 0) {
      throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型或 Key 已删除，无法生成章节', {
        actionUrl: '/settings/models',
      });
    }
    const prices = new Map<string, PriceRule | null>();
    for (const candidate of resolved) {
      const priceRow = await repos.prices
        .resolve(candidate.config.modelName, new Date())
        .catch(() => null);
      prices.set(candidate.config.id, priceRow === null ? null : priceRuleFromRow(priceRow));
    }
    const first = resolved[0]!;
    return {
      candidates: resolved.map((candidate) => ({
        gateway: candidate.gateway,
        modelId: candidate.config.id,
        modelName: candidate.config.modelName,
        mode: candidate.mode,
      })),
      prices,
      primaryModelId: first.config.id,
      primaryMode: first.mode,
      primaryModelName: first.config.modelName,
    };
  }

  /** 把「主笔」路由切到实际可用的备用模型（后续章直接用它，EX-04）。 */
  async function persistModelSwitch(
    taskType: ModelTaskType,
    fromModelId: string | null,
    toModelId: string,
  ): Promise<void> {
    const repos = requireRepos();
    const route = await repos.modelRoutes.get(taskType);
    const fallbacks = [fromModelId, ...(route?.fallbackModelIds ?? [])].filter(
      (id): id is string => typeof id === 'string' && id !== toModelId,
    );
    await repos.modelRoutes.upsert({
      taskType,
      primaryModelId: toModelId,
      fallbackModelIds: [...new Set(fallbacks)],
      params: route?.params ?? null,
    });
  }

  /**
   * 检索规划用哪条路由：`memory_extract`（便宜的记忆侧槽位）。
   *
   * 为什么不是 writer：规划只要一小段 JSON，用主笔模型等于给每章多买一次「贵」调用；
   * 记忆官路由本来就在跑「读全书、产约束」这类活，语义最接近。没配记忆官时 resolver
   * 会回落到其它 chat 模型（`streamChat` 只要求能对话），所以这里不额外判死。
   *
   * 返回 null = 没有可用模型 / fake 模式 / 无库：调用方据此跳过规划并留痕，不重试。
   */
  async function resolvePlannerGateway(): Promise<ChatGateway | null> {
    const injected = options.plannerGatewayFactory;
    if (injected !== undefined) {
      return await Promise.resolve()
        .then(() => injected())
        .catch(() => null);
    }
    // fake 模式下不规划：测试要的是确定性，规划只会给每次生成多一次假调用
    if (config.fakeModel) return null;
    if (repos === null) return null;
    const candidates = await resolveChatCandidates(repos, options.vault ?? null, {
      taskType: 'memory_extract',
      platformKeys: config.platformKeys,
    }).catch(() => []);
    return candidates[0]?.gateway ?? null;
  }

  async function buildGenerationInput(
    chapterId: string,
    promptOverrides?: Partial<Record<PromptLayerCode, string>>,
  ): Promise<{
    chapter: Record<string, unknown>;
    workId: string;
    chapterNo: number;
    context: Parameters<typeof generateChapter>[1]['context'];
    prompt: Parameters<typeof generateChapter>[1]['prompt'];
    promptVersions: Record<string, string>;
    ruleContext: Parameters<typeof generateChapter>[1]['ruleContext'];
    /** 本章输出预算（token）：与输出预留同值，真正发到请求的 max_tokens 上。 */
    maxTokens: number;
  }> {
    const authoringStore = requireAuthoring();
    const chapterStore = requireStore();
    const detail = await chapterStore.getChapterDetail(chapterId);
    if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
    const chapter = detail.chapter;

    const l2 = await authoringStore.getLatestConfirmedOutline(chapter.workId, 'L2');
    if (l2 === null) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '章纲尚未确认，不能发起章节生成', {
        nextAction: '确认 L2 章纲',
        actionUrl: `/works/${chapter.workId}/outline`,
      });
    }
    const outlineDetail = await authoringStore.getOutline(l2.id, { chapterLimit: 500 });
    const outlineChapter = outlineDetail?.chapters.find((item) => item.chapterNo === chapter.chapterNo);
    const outlineText =
      outlineChapter === undefined
        ? `第 ${String(chapter.chapterNo)} 章（本章暂无章纲条目）`
        : `第 ${String(chapter.chapterNo)} 章 ${outlineChapter.title ?? ''}\n事件：${JSON.stringify(outlineChapter.events ?? [])}\n钩子：${outlineChapter.hook ?? ''}`;

    const bible = await authoringStore.getLatestBible(chapter.workId);
    const bibleItems: { id: string; content: string; tokens?: number }[] = [];
    if (bible !== null) {
      for (const character of bible.characters) {
        bibleItems.push({
          id: `char-${character.id}`,
          content: `人物 ${character.name}：${character.role ?? ''} / ${character.identity ?? ''} / ${character.traits ?? ''}`,
        });
      }
      for (const rule of bible.world) {
        bibleItems.push({
          id: `world-${rule.id}`,
          content: `世界规则 ${rule.name}：${rule.rule ?? ''}；禁忌：${rule.taboo ?? ''}`,
        });
      }
    }
    if (bibleItems.length === 0) {
      bibleItems.push({ id: 'bible-empty', content: '（暂无设定圣经，按章纲自由创作）' });
    }

    // —— v1.3 上下文补强（Pagekin A-01~A-05）——
    // 上一章全文：必需前驱；第 1 章没有。
    const previous =
      chapter.chapterNo > 1
        ? await chapterStore.getChapterBodyByNo(chapter.workId, chapter.chapterNo - 1)
        : null;
    const previousChapterItems =
      previous === null
        ? []
        : [
            {
              id: `prev-${previous.versionId}`,
              content: previous.body,
              meta: {
                revision: previous.versionId,
                contentHash: createHash('sha256').update(previous.body, 'utf8').digest('hex'),
              },
            },
          ];

    // 后续计划边界：当前章 +1~+5 章纲，仅作「不得提前」约束。
    const futureChapters = (outlineDetail?.chapters ?? []).filter(
      (item) => item.chapterNo > chapter.chapterNo && item.chapterNo <= chapter.chapterNo + 5,
    );
    const futurePlanText = futureChapters
      .map(
        (item) =>
          `第 ${String(item.chapterNo)} 章 ${item.title ?? ''}｜事件：${JSON.stringify(item.events ?? [])}｜钩子：${item.hook ?? ''}`,
      )
      .join('\n');
    const futurePlanItems =
      futurePlanText === ''
        ? []
        : [{ id: `future-${l2.id}-${String(chapter.chapterNo)}`, content: futurePlanText }];

    // 活跃叙事线索：未回收伏笔，≤6 条。
    const threadItems = (bible?.foreshadows ?? [])
      .filter((foreshadow) => foreshadow.status === 'open')
      .slice(0, 6)
      .map((foreshadow) => ({
        id: `thread-${foreshadow.id}`,
        content: `伏笔「${foreshadow.label}」：埋设第 ${String(foreshadow.setChapterNo ?? '?')} 章，计划第 ${String(foreshadow.plannedPayoffChapterNo ?? '?')} 章回收${foreshadow.notes === null ? '' : `；${foreshadow.notes}`}`,
        meta: { revision: foreshadow.id },
      }));

    // 近章摘要（新→旧）。
    const summaries = await chapterStore.getRecentSummaries(chapter.workId, chapter.chapterNo, 5);
    const summaryItems = summaries.map((summary) => ({
      id: `summary-${String(summary.chapterNo)}`,
      content: `第 ${String(summary.chapterNo)} 章摘要：${summary.summary}`,
    }));

    // 灵感素材（S3-UI-02 / FR-20）：作者手工精选，注入优先级低于作品档案（bible priority 1 < material 12）。
    const materialItems: { id: string; content: string; tokens?: number }[] = [];
    const materials = await authoringStore
      .listMaterials({ workId: chapter.workId, limit: 6 })
      .catch(() => null);
    for (const material of materials?.items ?? []) {
      const source =
        typeof material.source === 'object' && material.source !== null
          ? (material.source as Record<string, unknown>)
          : {};
      const from = typeof source.from === 'string' ? source.from : null;
      materialItems.push({
        id: `material-${material.id}`,
        content: `素材「${material.title ?? material.content.slice(0, 20)}」${material.tags.length > 0 ? `（标签：${material.tags.join('、')}）` : ''}：${material.content}${from === null ? '' : `［来源：${from}］`}`,
      });
    }

    // 作品级创作参数（FR-05）：仿写强度同时决定 L3 样本段数与 L5 清单档，读一次复用。
    const workSettings = await authoringStore.getWorkSettings(chapter.workId).catch(() => null);
    const strength = strengthFromWorkSetting(workSettings?.imitationStrength ?? 'medium');

    // 参与融合的书（勾选 ∩ 已解析 ∩ 按导入顺序前 ref_count 本）：档案样本与片段召回共用同一口径。
    const participatingRefIds = await authoringStore
      .listParticipatingRefIds(chapter.workId)
      .catch(() => [] as readonly string[]);

    /**
     * 仿写方案（批次 E）：作者选定的那一份在本章怎么生效。
     * 没选过方案时 `referenceRefIds` 就是原参与集合、权重表为空，
     * 下面每一处的行为与改动前逐字一致。
     */
    const adoptedFusionPlan = await authoringStore
      .getAdoptedFusionPlan(chapter.workId)
      .catch(() => null);
    const fusion = computeFusionEffect(
      adoptedFusionPlan === null
        ? null
        : { plans: adoptedFusionPlan.plans, selectedOrdinal: adoptedFusionPlan.selectedOrdinal },
      participatingRefIds,
    );
    if (fusion.plan !== null) {
      logger.info('本章按融合方案生效', {
        chapterNo: chapter.chapterNo,
        orientation: fusion.orientation,
        roles: describeRoles(fusion.plan),
        avoidedBooks: fusion.avoidedRefIds.length,
      });
    }

    // L3 样本（FR-05「轻 1–2 / 中 2–3 / 重 3–5」+ P-04 voice anchor + ADR-11「先减样本」）：
    // 两条腿——档案样本优先（模型挑过的，质量更高），不足的额度用参考书原文块补齐。
    // 这样「不抽档案」也能有文风锚点，仿写强度不再是设置页上的死字段。
    const latestArchives = await authoringStore
      .listLatestArchives(chapter.workId)
      .catch(() => []);
    const orderedArchives = orderArchivesForSamples(latestArchives, participatingRefIds, fusion);
    const sampleOrder = sampleRefOrder(fusion, fusion.referenceRefIds);
    const sampleSourceIds = orderedArchives.map((item) => item.id);
    const sampleLimit = resolveStrengthProfile(strength).sampleLimit;
    const archiveSampleTexts = selectSamplesByStrength(
      archiveStyleSamples(orderedArchives.flatMap((item) => item.style?.samples ?? [])),
      strength,
    );
    const missingSamples = Math.max(sampleLimit - archiveSampleTexts.length, 0);
    // 原文块取样是零模型调用的纯 SQL：只有额度不足时才查，额度够了不多打一次库。
    // 书序按方案排（文风锚在前），被标成 avoid 的书整本退出——它出现在样本里就是"照着仿"。
    const rawSampleTexts =
      missingSamples === 0 || sampleOrder.length === 0
        ? []
        : buildStyleSamples(
            await authoringStore
              .listRefStyleChunks(sampleOrder, { perRef: Math.min(missingSamples + 1, 4) })
              .catch(() => []),
            { limit: missingSamples },
          );
    const sampleTexts = [...archiveSampleTexts, ...rawSampleTexts];
    const sampleItems = sampleTexts.map((text, index) => ({
      id: `sample-${sha256Hex(text).slice(0, 12)}-${String(index)}`,
      content: `参考样本 ${String(index + 1)}：${text}`,
    }));

    // 参考书片段（PRD 7.3-B 可选段 + 架构 §8.1 三层检索）：铁律同记忆官——
    // 嵌入/粗召回/混合检索任何一步失败都只让该段变空，绝不让章节生成失败。
    const boostTerms = [
      ...(bible?.characters ?? []).map((character) => character.name),
      ...(bible?.world ?? []).map((rule) => rule.name),
    ].filter((name) => name.trim() !== '' && outlineText.includes(name));
    // 真实嵌入优先：fake 模式只替身「正文生成」，召回仍要打真模型——
    // 否则查询向量会退化成 hash，与库里的真向量不在同一空间（分数是噪声）。
    const embedding =
      options.embedding ??
      (await resolveEmbeddingProvider(repos, options.vault ?? null, {
        platformKeys: config.platformKeys,
        onWarn: (message) => logger.warn(message),
      }).catch(() => null)) ??
      (config.fakeModel ? createHashEmbeddingProvider() : null);
    // 重排器：没有配置 / 装配失败都返回 null（不重排），绝不阻断生成
    const rerank =
      options.rerank === undefined
        ? await resolveRerank(repos, options.vault ?? null, {
            onWarn: (message) => logger.warn(message),
          }).catch(() => null)
        : {
            provider: options.rerank,
            candidateLimit: normalizeRerankCandidateLimit(options.rerankCandidateLimit),
          };
    // 生成前「检索规划」开关（A+B 的 B 层）：auto = 只有「重」仿写档才多花这一次轻量调用。
    // 读原始 JSON 再 normalize，比走 getPipeline 少一次「角色模型是否存在」的查询。
    const planningMode = normalizePipelineConfig(
      await authoringStore.getPipeline(chapter.workId).catch(() => null),
    ).referencePlanning;
    const planningEnabled = planningMode === 'always' || (planningMode === 'auto' && strength === 'heavy');
    // 书名映射：目录给规划器看，标签给作者看——两处都要「《书名》」，不要 uuid 前 8 位。
    const refTitles = new Map(
      (await authoringStore.listRefs(chapter.workId).catch(() => [])).map(
        (ref) => [ref.id, ref.title] as const,
      ),
    );

    const refRecall = await recallReferencesWithPlan(
      {
        pool,
        embedding,
        rerank: rerank?.provider ?? null,
        ...(rerank === null ? {} : { rerankCandidateLimit: rerank.candidateLimit }),
        plannerGateway: () => resolvePlannerGateway(),
        warn: (message) => logger.warn(message),
      },
      {
        workId: chapter.workId,
        outline: outlineText,
        summaries: summaryItems.map((item) => item.content),
        boostTerms,
        terms: [...outlineRecallTerms(outlineChapter ?? {}), ...boostTerms],
        refIds: fusion.referenceRefIds,
        catalog:
          planningEnabled && fusion.referenceRefIds.length > 0
            ? await loadReferenceCatalog(authoringStore, {
                refIds: fusion.referenceRefIds,
                titles: refTitles,
              })
            : [],
        enabled: planningEnabled,
      },
    );
    if (refRecall.note !== null || refRecall.degraded) {
      logger.info('本章参考书片段降级', {
        chapterNo: chapter.chapterNo,
        degraded: refRecall.degraded,
        reranked: refRecall.reranked,
        note: refRecall.note ?? '无查询向量，走词法+实体',
      });
    }
    if (refRecall.planStatus === 'completed' || refRecall.planStatus === 'skipped') {
      logger.info('本章参考书检索规划', {
        chapterNo: chapter.chapterNo,
        status: refRecall.planStatus,
        model: refRecall.planModel,
        intents: refRecall.plan.map((item) => `${item.book ?? '全部'}：${item.query}（${String(item.hits)} 条）`),
        added: refRecall.planAdded,
        note: refRecall.planNote,
      });
    }
    // 规划调用的成本也进账：否则「多花的那一次调用」在成本看板里完全隐形
    if (refRecall.planUsage.tokensIn > 0 && repos !== null) {
      const priceRow =
        refRecall.planModel === null
          ? null
          : await repos.prices.resolve(refRecall.planModel, new Date()).catch(() => null);
      const costMicro =
        priceRow === null
          ? 0n
          : computeCostMicro({
              tokensIn: refRecall.planUsage.tokensIn,
              tokensOut: refRecall.planUsage.tokensOut,
              rule: priceRuleFromRow(priceRow),
            });
      await repos.usage
        .record({
          workId: chapter.workId,
          chapterId: chapter.id,
          // 规划是记忆侧旁路（不是主笔），归 memory 便于成本看板按角色分账
          role: 'memory',
          tokensIn: refRecall.planUsage.tokensIn,
          tokensOut: refRecall.planUsage.tokensOut,
          costMicro,
        })
        .catch(() => undefined);
    }
    // 方案权重只做**小幅**优先（≤ +25%）：检索与重排已经挣到的排序不被推翻，
    // 只在"分数接近"时让文风锚那本书更容易挤进 12 条的额度。
    const orderedPassages = orderByFusionWeight(refRecall.passages, fusion, REFERENCE_MAX_ITEMS);
    const referenceItems = orderedPassages.map((passage) => ({
      id: passage.id,
      content: passage.content,
      priority: passage.priority,
    }));

    // 召回片段（自有作品前文，PRD 7.3-B 可选段）：排除本章与上一章
    //（上一章已作为必需段全文注入，再召回一次只会重复占预算）。
    const ownRecall = await recallOwnPassages(
      { pool, embedding, warn: (message) => logger.warn(message) },
      {
        workId: chapter.workId,
        outline: outlineText,
        summaries: summaryItems.map((item) => item.content),
        terms: [...outlineRecallTerms(outlineChapter ?? {}), ...boostTerms],
        boostTerms,
        excludeChapterIds: [chapter.id, previous?.chapterId ?? ''].filter((id) => id !== ''),
      },
    );
    if (ownRecall.note !== null || ownRecall.degraded) {
      logger.info('本章召回片段降级', {
        chapterNo: chapter.chapterNo,
        degraded: ownRecall.degraded,
        note: ownRecall.note ?? '无查询向量，走词法+实体',
      });
    }
    // 嵌入也进成本看板：价目表暂无 embedding 价目，cost=0，但 token 可观测
    if (ownRecall.embedTokensIn > 0 && repos !== null) {
      await repos.usage
        .record({
          workId: chapter.workId,
          chapterId: chapter.id,
          role: 'embedding',
          tokensIn: ownRecall.embedTokensIn,
          tokensOut: 0,
          costMicro: 0n,
        })
        .catch(() => undefined);
    }

    // 窗口与输出预留都取「主笔路由候选里最小的那个窗口」：只按主选算，
    // 一旦故障切换到小窗口模型（本机档 24K）组装好的上下文就会直接超窗。
    const reposForWindow = requireRepos();
    const writerRoute = await reposForWindow.modelRoutes.get('writer').catch(() => null);
    const candidateIds = [writerRoute?.primaryModelId ?? null, ...(writerRoute?.fallbackModelIds ?? [])].filter(
      (id): id is string => typeof id === 'string' && id !== '',
    );
    const windows: number[] = [];
    let primaryCapabilities: unknown = null;
    for (const [index, id] of candidateIds.entries()) {
      const cfg = await reposForWindow.models.getById(id).catch(() => null);
      if (cfg === null) continue;
      if (index === 0) primaryCapabilities = cfg.capabilities;
      windows.push(resolveContextWindow(cfg.capabilities));
    }
    const modelWindow = windows.length === 0 ? resolveContextWindow(null) : Math.min(...windows);
    // 本章目标字数：以章纲的 word_target 为准（作者可在大纲页改），缺它才用项目统一口径 4000。
    // 此前这里写死 3000，章纲填多少都不生效，输出预留也跟着错。
    const chapterWordTarget = normalizeChapterWordTarget(outlineChapter?.wordTarget ?? WORD_TARGET);
    // 输出预留按章目标算，不按窗口比例：24K 窗口下 9% 只有 ~1.8K token，
    // 而写满 4000 字要 ~2.8K，按比例缩放的结果就是正文被截断（2026-10-28 实测踩过）。
    const writerOutputTokens = estimateOutputTokensForChars(chapterWordTarget);

    const context: Parameters<typeof generateChapter>[1]['context'] = {
      modelWindow,
      outputReserveTokens: writerOutputTokens,
      // k 也走 capabilities.token_ratio：不同分词器的模型按 1.7 一律算会系统性偏差
      k: resolveTokenRatio(primaryCapabilities),
      bible: bibleItems,
      // 不写死 tokens：章纲常含 events JSON / 信息增量 / 钩子，实际远超 160 token。
      // 让组装器按正文估算，预算与 manifest 才不会低估这段必需内容。
      outline: [{ id: `outline-${String(chapter.chapterNo)}`, content: outlineText }],
      previousChapter: previousChapterItems,
      futurePlan: futurePlanItems,
      threads: threadItems,
      summaryDetail: summaryItems,
      material: materialItems,
      recall: ownRecall.items,
      reference: referenceItems,
      samples: sampleItems,
      promptCore: [],
      sourceIds: {
        bible: bible?.id ?? 'none',
        outline: l2.id,
        previous_chapter: previous?.versionId ?? 'none',
        threads: bible?.id ?? 'none',
        sample: sampleSourceIds.length === 0 ? 'none' : sampleSourceIds.join(','),
        reference: refRecall.refIds.length === 0 ? 'none' : refRecall.refIds.join(','),
        recall: ownRecall.versionIds.length === 0 ? 'none' : ownRecall.versionIds.join(','),
      },
      // 人读来源：上下文页要显示「本章参考了哪本书」，不是 8 位 uuid
      sourceLabels: {
        ...(sampleTexts.length === 0
          ? {}
          : {
              sample:
                archiveSampleTexts.length === 0
                  ? '参考书原文取样'
                  : rawSampleTexts.length === 0
                    ? `档案样本 v${String(orderedArchives[0]?.version ?? '?')}`
                    : `档案样本 ${String(archiveSampleTexts.length)} 段 + 原文取样 ${String(rawSampleTexts.length)} 段`,
            }),
        ...(refRecall.refIds.length === 0
          ? {}
          : {
              reference:
                refRecall.refIds
                  .map((refId) => `《${refTitles.get(refId) ?? refId.slice(0, 8)}》`)
                  .join('、') +
                (refRecall.planStatus === 'completed' && refRecall.plan.length > 0
                  ? `（按需检索 ${String(refRecall.plan.length)} 处）`
                  : ''),
            }),
      },
    };

    // 提示词版本库（S2-AI-02）：作品模板 > 全局模板；缺配置回落到内置兜底。
    const resolvedLayers = await requirePrompt()
      .resolveLayers(chapter.workId)
      .catch(() => ({}) as Record<string, never>);
    // L5 兜底按作品「仿写强度」选版本（light=basic 8 / medium=standard 12 / heavy=strong 15 条）；
    // 用户自己存过 L5 模板时仍以模板优先，强度只决定兜底档。
    const l5Variant = negativeListForWorkSetting(strength).variant;
    const pickLayer = async (
      layer: PromptLayerCode,
      fallbackId: string,
      fallbackContent: string,
    ): Promise<{ versionId: string; content: string }> => {
      const overrideId = promptOverrides?.[layer];
      if (overrideId !== undefined) {
        const version = await requirePrompt().getVersion(overrideId).catch(() => null);
        if (version !== null) return { versionId: version.id, content: version.content };
      }
      const resolved = resolvedLayers[layer];
      return resolved === undefined
        ? { versionId: fallbackId, content: fallbackContent }
        : { versionId: resolved.versionId, content: resolved.content };
    };
    const promptL1 = await pickLayer('L1', 'builtin-l1', '你是小说主笔，只写当前章节；保持人物、时间线与世界观一致。');
    // 兜底文案与 0043 播种到模板库的 L2.style 同口径：模板库正常时走库里的版本，
    // 库缺失时才用这一条，两处不能一个只说「别堆短句」、一个给了正向节奏锚。
    const promptL2 = await pickLayer('L2', 'builtin-l2', '文风：与已有章节保持一致。句长随场景走：动作与对话密集处可以短，铺陈、心理与景物处要有承得住气息的长句；一段之内长短交替，不要让连续五句以上都落在同一个长度区间。不刻意堆短句，也不把每句都写成长句；少用套话与总结句；对话与叙述都为当前场景服务。');
    // L5 的优先级（PRD 7.4「轻/中/重 = 基础/标准/强化清单」要真的生效）：
    // A/B 覆盖 > 本作品自己的 L5 模板 > 仿写强度决定的清单 > 全局 L5 模板（0012/0013 播种的通用档）。
    // 全局模板不得压过作品级创作参数，否则 imitationStrength 会退化成设置页上的死字段。
    const l5OverrideId = promptOverrides?.L5;
    const l5WorkTemplate = resolvedLayers.L5?.scope === 'work' ? resolvedLayers.L5 : null;
    let promptL5: { versionId: string; content: string };
    if (l5OverrideId !== undefined) {
      promptL5 = await pickLayer('L5', `builtin-l5:${l5Variant}`, renderNegativeListByWorkSetting(strength));
    } else if (l5WorkTemplate !== null && l5WorkTemplate !== undefined) {
      promptL5 = { versionId: l5WorkTemplate.versionId, content: l5WorkTemplate.content };
    } else {
      promptL5 = {
        versionId: `builtin-l5:${l5Variant}`,
        content: renderNegativeListByWorkSetting(strength),
      };
    }
    const l4Task = await pickLayer('L4', 'builtin-l4', '任务：写当前章节。');
    const promptVersions: Record<string, string> = {
      L1: promptL1.versionId,
      L2: promptL2.versionId,
      L4: l4Task.versionId,
      L5: promptL5.versionId,
    };
    // 「是否注入结构参考」这一腿（PRD 7.4）挂在 L4 动态段上：没有样本时不给指令，
    // 否则模型会收到一条「参考样本结构」的空引用。
    const structureInstruction =
      (sampleItems.length === 0 ? '' : `\n${structureInstructionFor(strength)}`) +
      // 融合方案的一句话指令（批次 E）：告诉主笔本章文风向哪本靠拢、结构取自哪本、必须避开什么。
      // 没启用方案时是空串，与改动前逐字一致。
      fusionDirectiveFor(fusion.plan);
    const prompt: Parameters<typeof generateChapter>[1]['prompt'] = {
      taskKind: 'chapter_draft',
      layers: {
        L1: promptL1,
        L2: promptL2,
        L5: promptL5,
        L4: {
          versionId: l4Task.versionId,
          content: `${l4Task.content}
写第 ${String(chapter.chapterNo)} 章《${chapter.title ?? ''}》，目标 ${String(chapterWordTarget)} 字，正文一律简体中文书写。
章纲见下方【章纲】段，按其中的事件、信息增量与章末收束写，不必复述。${structureInstruction}`,
        },
      },
      vars: { chapterNo: chapter.chapterNo, wordTarget: chapterWordTarget },
      budget: { window: modelWindow, reservedTokens: writerOutputTokens },
    };

    const ruleContext: Parameters<typeof generateChapter>[1]['ruleContext'] = buildRuleContext({
      chapterNo: chapter.chapterNo,
      bible,
      outlineEvents: outlineChapter?.events ?? [],
    });

    return {
      chapter: detail as unknown as Record<string, unknown>,
      workId: chapter.workId,
      chapterNo: chapter.chapterNo,
      context,
      prompt,
      promptVersions,
      maxTokens: writerOutputTokens,
      ruleContext,
    };
  }

  async function runGeneration(params: {
    generationId: string;
    taskId: string;
    unitKey: string;
    chapterId: string;
    workId: string;
    baseVersionId: string | null;
    candidates: readonly FailoverCandidate[];
    prices: ReadonlyMap<string, PriceRule | null>;
    primaryModelId: string | null;
    primaryMode: 'byok' | 'platform';
    primaryModelName: string | null;
    promptOverrides?: Partial<Record<PromptLayerCode, string>>;
    /** 批量场景：巡检节奏由 runBatch 统一接管（每 N 章 + 收尾），章内不再按频率自动巡检。 */
    skipAudit?: boolean;
  }): Promise<void> {
    const chapterStore = requireStore();
    const repository = requireRepos();
    let writerLease: ResourceLease | null = null;
    let metaPublished = false;
    let partial = '';
    let firstTokenAt: number | null = null;
    const startedAt = Date.now();

    // S2-AI-01：一次逻辑调用内的重试与切模型（attempts 落库、切换改路由、SSE warning）。
    const failover = createFailoverGateway({
      candidates: params.candidates,
      ...(options.failoverRetryDelayMs === undefined
        ? {}
        : { retryDelayMs: options.failoverRetryDelayMs }),
      onAttempt: (attempt) =>
        repository.generationAttempts
          .record({
            generationId: params.generationId,
            attemptNo: attempt.attemptNo,
            modelId: attempt.modelId,
            errorCode: attempt.errorCode,
            httpStatus: attempt.httpStatus,
            startedAt: attempt.startedAt,
            endedAt: attempt.endedAt,
          })
          .then(() => undefined)
          .catch(() => undefined),
      onSwitch: async (info) => {
        await repository.events
          .record({
            name: 'model_switched',
            workId: params.workId,
            chapterId: params.chapterId,
            taskId: params.taskId,
            props: {
              taskType: 'writer',
              fromModelId: info.fromModelId,
              toModelId: info.toModelId,
              fromModelName: info.fromModelName,
              toModelName: info.toModelName,
              attemptNo: info.attemptNo,
              errorCode: info.errorCode,
            },
          })
          .catch(() => undefined);
        if (info.toModelId !== null) {
          await persistModelSwitch('writer', info.fromModelId, info.toModelId).catch((error: unknown) => {
            logger.warn('切换模型路由失败（本次生成仍继续）', { err: errorMessageOf(error) });
          });
        }
        hub.publish(params.generationId, 'warning', {
          code: 'E_MODEL_SWITCHED',
          message: `主模型 ${info.fromModelName} 连续失败，已切换备用模型 ${info.toModelName}`,
          fromModel: info.fromModelName,
          toModel: info.toModelName,
          attemptNo: info.attemptNo,
        });
      },
    });
    try {
      await repository.tasks.start(params.taskId);
      await repository.tasks.startStep(params.taskId, params.unitKey);
      await chapterStore.markGenerationRunning(params.generationId);

      const prepared = await buildGenerationInput(params.chapterId, params.promptOverrides);
      const calibration =
        params.primaryModelId === null
          ? null
          : (await requirePrompt().listCalibrations(params.primaryModelId).catch(() => []))
              .find((row) => row.layer === 'L4') ?? null;

      // ── 记忆官（S2-AI-06）：任何失败都降级，不让本章失败 ──
      const pipelineView = await requirePipeline().getPipeline(params.workId).catch(() => null);
      // 频率按全书累计字数分档（不是单章字数）：20 万字以上才会切到每 5 章。
      const workWordCount = await chapterStore.getWorkWordCount(params.workId).catch(() => 0);
      const memory = await requirePipeline()
        .runMemory({
          workId: params.workId,
          chapterId: params.chapterId,
          chapterNo: prepared.chapterNo,
          generationId: params.generationId,
          taskId: params.taskId,
          wordCount: workWordCount,
        })
        .catch((error: unknown) => {
          logger.warn('记忆官阶段异常，主笔用本地上下文继续', { err: errorMessageOf(error) });
          return null;
        });
      if (memory !== null && memory.enabled) {
        hub.publish(params.generationId, 'phase', {
          role: 'memory',
          status: memory.degraded ? 'degraded' : memory.called ? 'completed' : 'skipped',
          model: memory.modelName,
          ...(memory.hash === null ? {} : { constraintBundleHash: memory.hash }),
          interval: memory.interval,
          durationMs: memory.durationMs,
        });
        if (memory.degraded) {
          hub.publish(params.generationId, 'warning', {
            code: 'E_MEMORY_DEGRADED',
            message: `记忆官降级（${memory.reason ?? 'unknown'}），本章改用本地上下文写作`,
            reason: memory.reason ?? null,
            detail: memory.detail ?? null,
          });
        }
      }
      // 约束包走**独立上下文段**（§8.1：priority 3、必需段不裁、进 manifest 与设置页清单），
      // 不再拼进 L4 字符串——拼进去会让它绕过 80% 窗口预算与溢出判定，
      // 并使「manifest 即发送清单」（§9.5）出现「实际发了但清单里没有」的破口。
      // 记忆官降级时 sections 为空：该段不写 manifest，主笔沿用本地上下文。
      const constraintItems =
        memory === null || memory.bundle === null
          ? []
          : constraintBundleSections(memory.bundle).map((section) => ({
              id: `constraint-${section.key}`,
              content: section.text,
            }));

      // 「主笔」路由参数 → 采样旋钮（top_p / 重复惩罚 / 种子 / 关思考）。
      // 越界值由 normalizeSampling 丢掉并记警告：一个手滑的数字不该让整章失败，
      // 但悄悄发一个没意义的数上去更难查。
      const routeParams = await repository.modelRoutes
        .get('writer')
        .then((route) => (route?.params ?? null) as Record<string, unknown> | null)
        .catch(() => null);
      const { sampling: writerSampling, dropped } = normalizeSampling(routeParams);
      if (dropped.length > 0) {
        logger.warn('主笔路由参数有非法采样值，已丢弃', { dropped });
      }

      /**
       * 本机主笔：同一刻只放一条任务进模型。
       * 跨作品并发时，两条 35B 生成会互相把对方从显存里挤出去（实测单章 41–48s → 225s），
       * 所以这里向资源调度器取租约；云端模型不进队列（没有本机资源争抢）。
       * 租约在 finally 释放，失败/取消都不会漏放。
       */
      if (params.primaryModelId !== null) {
        const primaryConfig = await repository.models
          .getById(params.primaryModelId)
          .catch(() => null);
        if (primaryConfig !== null && isLocalChatBaseUrl(primaryConfig.baseUrl)) {
          writerLease = await scheduler.acquire('local_writer', {
            scene: '单章生成',
            taskId: params.taskId,
          });
        }
      }

      const result = await generateChapter(repository, {
        workId: params.workId,
        chapterId: params.chapterId,
        taskId: params.taskId,
        unitKey: params.unitKey,
        generationId: params.generationId,
        gateway: failover,
        context: {
          ...prepared.context,
          // 降级留痕（S2-QA-07）：记忆失败时 manifest.memoryDegraded=true；正常运行只带 hash。
          constraint:
            memory === null
              ? { items: [], hash: 'none', memoryDegraded: true }
              : {
                  items: constraintItems,
                  hash: memory.hash ?? (memory.degraded ? 'memory-degraded' : 'none'),
                  memoryDegraded: memory.degraded,
                  ...(memory.modelName === null ? {} : { memoryModel: memory.modelName }),
                },
        },
        prompt: prepared.prompt,
        ruleContext: prepared.ruleContext,
        modelId: params.primaryModelId,
        mode: params.primaryMode,
        role: 'writer',
        pricedAt: new Date(),
        ...(calibration?.temperature === null || calibration?.temperature === undefined
          ? {}
          : { temperature: calibration.temperature }),
        ...(Object.keys(writerSampling).length === 0 ? {} : { sampling: writerSampling }),
        maxTokens: prepared.maxTokens,
        priceResolver: (modelId) => (modelId === null ? null : params.prices.get(modelId) ?? null),
        currentModelId: () => failover.lastUsed()?.modelId ?? null,
        currentMode: () => failover.lastUsed()?.mode ?? params.primaryMode,
        baseVersionId: params.baseVersionId,
        onToken: (delta, meta) => {
          if (firstTokenAt === null) firstTokenAt = Date.now();
          partial += delta;
          hub.publish(params.generationId, 'token', { i: meta.index, text: delta });
        },
        onGenerationReady: async (info) => {
          metaPublished = true;
          await chapterStore.updateGenerationMeta(params.generationId, {
            promptBundleHash: info.promptBundle.bundleHash,
            cachePrefixHash: info.promptBundle.cachePrefixHash,
            contextManifest: info.contextManifest as unknown as Record<string, unknown>,
            promptVersions: prepared.promptVersions,
            outlineVersion: null,
          });
          const budgetAtStart = await requireBudget()
            .snapshot(params.workId)
            .catch(() => null);
          hub.publish(params.generationId, 'meta', {
            generationId: params.generationId,
            chapterId: params.chapterId,
            model: params.primaryModelName ?? failover.model,
            mode: params.primaryMode,
            promptBundleHash: info.promptBundle.bundleHash,
            pipeline: {
              memoryModel: memory?.modelName ?? null,
              writerModel: params.primaryModelName ?? failover.model,
              auditorModel: pipelineView?.roles.auditor.modelName ?? null,
              memoryMode:
                memory === null || !memory.enabled
                  ? 'off'
                  : pipelineView?.config.mode ?? 'checkpoint',
              constraintBundleHash: memory?.hash ?? null,
              cachePrefixHash: info.promptBundle.cachePrefixHash,
            },
            budget: {
              limitMicro: budgetAtStart?.limitMicro.toString() ?? '0',
              usedMicro: budgetAtStart?.usedMicro.toString() ?? '0',
              pct: budgetAtStart?.pct ?? 0,
              action: budgetAtStart?.action ?? 'warn',
            },
          });
          hub.publish(params.generationId, 'phase', {
            role: 'writer',
            status: 'started',
            model: params.primaryModelName ?? failover.model,
            cachePrefixHash: info.promptBundle.cachePrefixHash,
          });
        },
      });

      await chapterStore
        .updateGenerationModel(params.generationId, {
          modelId: result.usedModelId,
          mode: result.usedMode,
        })
        .catch(() => undefined);
      await chapterStore.updateGenerationUsage(params.generationId, {
        durationMs: result.durationMs,
        ttftMs: firstTokenAt === null ? null : firstTokenAt - startedAt,
        usage: { tokensIn: 0, tokensOut: 0, costMicro: 0n },
      });
      await chapterStore
        .setGenerationResult(params.generationId, {
          resultVersionId: result.versionId,
          staleReason: result.staleReason,
        })
        .catch(() => undefined);
      if (result.truncated) {
        // 半章不能蒙混成完稿：正文保留（重跑代价更大），但必须留痕且前端可见。
        hub.publish(params.generationId, 'warning', {
          code: 'E_BODY_TRUNCATED',
          message:
            `本章在输出上限处被切断（正文 ${String(result.text.length)} 字，` +
            '结束原因 length），不是写完。要么提高该路由的 max_tokens，要么换更快的模型，或走分段续写',
          chars: result.text.length,
          reasoningChars: result.reasoningChars,
        });
        logger.warn('章节正文被输出上限截断', {
          generationId: params.generationId,
          chars: result.text.length,
          reasoningChars: result.reasoningChars,
        });
      }
      // 任务收尾不在这里做：单章由 startGeneration 的包装层完成，
      // 批量要等整批跑完再收——在这里 complete 会让第二章开始时撞「任务已 completed」。
      hub.publish(params.generationId, 'phase', {
        role: 'writer',
        status: 'completed',
        durationMs: result.durationMs,
      });
      // S2-AI-03：LLM 语义层（可选网关；失败/未配置只跳过，不阻断）。
      const llmLayer = await runLlmLayer({
        workId: params.workId,
        chapterId: params.chapterId,
        chapterNo: prepared.chapterNo,
        versionId: result.versionId,
        chapterText: result.text,
      }).catch((error: unknown) => {
        logger.warn('LLM 语义校验跳过', { err: errorMessageOf(error) });
        return null;
      });
      const ruleViews = result.rules.issues.map((issue, index) => ({
        id: `${params.generationId}-c${String(index)}`,
        dimension: issue.dimension,
        severity: issue.severity,
        span: issue.span,
        quote: issue.quote,
        evidence: issue.evidence,
      }));
      hub.publish(params.generationId, 'consistency', {
        open: ruleViews.length + (llmLayer?.issues.length ?? 0),
        issues: [...ruleViews, ...(llmLayer?.issues ?? [])],
      });
      // ── AI 文风风险旁路（S3-AI-02；FR-23 / ADR-23）──
      // 只提示不拦截：任何异常都转成 skipped + E_STYLE_RISK_SKIPPED，不改章节状态、不影响 done。
      const settings = await requireAuthoring().getWorkSettings(params.workId).catch(() => null);
      const autoReviseOn = settings?.autoRevise ?? false;
      const riskOutcome = await runtime.runAiStyleCheck(params.chapterId).catch((error: unknown) => {
        logger.warn('AI 文风风险旁路异常（章节状态不变）', { err: errorMessageOf(error) });
        return { status: 'skipped', reason: 'compute_failed' } as Record<string, unknown>;
      });
      const riskReport = riskOutcome.status === 'completed' ? (riskOutcome.report as AiStyleReport) : null;
      if (riskReport === null) {
        // 缺校准不等于「什么都没测」：把免校准的确定性读数一并推给前端，
        // 让作者能看到「这章短句占比多少」，而不是只有一句「诊断跳过」。
        const signals = riskOutcome.quickSignals as
          | { readonly shortSentenceRate?: number; readonly flags?: readonly string[] }
          | undefined;
        const shortRate =
          typeof signals?.shortSentenceRate === 'number'
            ? Math.round(signals.shortSentenceRate * 100)
            : null;
        hub.publish(params.generationId, 'warning', {
          code: 'E_STYLE_RISK_SKIPPED',
          message:
            shortRate === null
              ? '本次未生成 AI 文风风险诊断（校准缺失或计算失败）；本章仍可正常采纳。'
              : `本次未出风险分（缺人类语料校准）；免校准读数：短句占比 ${String(shortRate)}%。本章仍可正常采纳。`,
          reason: String(riskOutcome.reason ?? 'compute_failed'),
          ...(signals === undefined ? {} : { quickSignals: signals }),
        });
      }

      // ⑤ 只有 high/very_high + 具体证据才触发定向修订；产物仍是待合并稿，
      // 必须过 plot-invariant-v1 与作者逐段确认，绝不自动覆盖正文。
      // 开关未开时只把证据留在审查卡（只读），不消耗模型额度。
      let revisionOutcome: { readonly ok: true; readonly pendingVersionId: string | null } | { readonly ok: false; readonly code: string; readonly message: string } | null = null;
      if (riskReport !== null
        && (riskReport.band === 'high' || riskReport.band === 'very_high')
        && riskReport.evidence.length > 0
        && autoReviseOn) {
        const styleHints = riskReport.evidence.map((item) => item.suggestion);
        revisionOutcome = await runtime
          .reviseChapterStyle(params.chapterId, { mode: 'auto', styleHints })
          .then(
            (revision) => ({
              ok: true as const,
              pendingVersionId: typeof revision.pendingVersionId === 'string' ? revision.pendingVersionId : null,
            }),
            (error: unknown) => ({
              ok: false as const,
              code: errorCodeOf(error),
              message: errorMessageOf(error),
            }),
          );
      }

      // `style` 帧契约是 0..1 次（§6.4）：风险与修订结果合并进同一帧，不分两次发。
      const pendingRevisionId = revisionOutcome !== null && revisionOutcome.ok ? revisionOutcome.pendingVersionId : null;
      hub.publish(params.generationId, 'style', {
        metrics: result.style.metrics,
        hits: result.style.hits.length,
        revision: {
          available: true,
          autoReviseOn,
          ...(pendingRevisionId === null
            ? {}
            : { triggeredBy: riskReport?.band ?? null, pendingVersionId: pendingRevisionId }),
        },
        ...(riskReport === null ? {} : { risk: riskReport }),
      });
      if (revisionOutcome !== null && !revisionOutcome.ok) {
        hub.publish(params.generationId, 'warning', {
          code: revisionOutcome.code,
          message: `自动文风修订未产出（${revisionOutcome.message}）；成稿与采纳不受影响。`,
        });
      }

      // ── 巡检官（S2-AI-06）：低频全书巡检，只报不改 ──
      // 批量场景（skipAudit）节奏归 runBatch：每 N 章一次 + 收尾一次，避免同章重复巡检烧两遍钱。
      const audit = params.skipAudit === true ? null : await requirePipeline()
        .runAudit({
          workId: params.workId,
          chapterId: params.chapterId,
          chapterNo: prepared.chapterNo,
          versionId: result.versionId,
          wordCount: workWordCount,
          generationId: params.generationId,
        })
        .catch((error: unknown) => {
          logger.warn('全书巡检异常（不影响本章结果）', { err: errorMessageOf(error) });
          return null;
        });
      if (audit !== null && audit.ran) {
        hub.publish(params.generationId, 'phase', {
          role: 'auditor',
          status: audit.status,
          model: audit.modelName,
          fromChapter: audit.fromChapter,
          toChapter: audit.toChapter,
          durationMs: audit.durationMs,
        });
        if (audit.issueCount > 0) {
          hub.publish(params.generationId, 'audit', {
            detector: 'fullbook_llm',
            count: audit.issueCount,
            summary: audit.summary,
            fromChapter: audit.fromChapter,
            toChapter: audit.toChapter,
          });
        }
      }
      // 巡检成本已按 generationId 入账：重算一次，让 generations.cost_micro 与账本按角色求和一致（S2-QA-07 ④）。
      await chapterStore
        .updateGenerationUsage(params.generationId, {
          durationMs: result.durationMs,
          ttftMs: firstTokenAt === null ? null : firstTokenAt - startedAt,
        })
        .catch(() => undefined);
      const usage = await chapterStore.getGeneration(params.generationId);
      const byRole = await repository.usage
        .aggregateByRole(params.workId)
        .catch(() => []);
      const alerts = await requireBudget()
        .recordAlerts(params.workId)
        .catch(() => []);
      const budgetAfter = await requireBudget()
        .snapshot(params.workId)
        .catch(() => null);
      const roleOf = (role: 'memory' | 'writer' | 'auditor'): string =>
        byRole.find((item) => item.role === role)?.costMicro.toString() ?? '0';
      hub.publish(params.generationId, 'cost', {
        tokensIn: usage?.usage.tokensIn ?? 0,
        tokensOut: usage?.usage.tokensOut ?? 0,
        costMicro: usage?.usage.costMicro ?? '0',
        byRole: {
          memory: roleOf('memory'),
          writer: roleOf('writer'),
          auditor: roleOf('auditor'),
        },
        cache: {
          hitTokens: usage?.usage.cacheHitTokens ?? 0,
          missTokens: usage?.usage.cacheMissTokens ?? usage?.usage.tokensIn ?? 0,
        },
        cumulativeMicro: budgetAfter?.usedMicro.toString() ?? usage?.usage.costMicro ?? '0',
        budgetPct: budgetAfter?.pct ?? 0,
        ...(budgetAfter === null ? {} : { budget: budgetView(budgetAfter) }),
      });
      if (alerts.length > 0) {
        hub.publish(params.generationId, 'budget', {
          alerts: alerts.map((alert) => ({ threshold: alert.threshold, pct: alert.pct })),
          ...(budgetAfter === null ? {} : budgetView(budgetAfter)),
        });
      }
      hub.publish(params.generationId, 'done', {
        status: 'completed',
        versionId: result.versionId,
        versionNo: result.versionNo,
        words: result.chapter.wordCount,
        durationMs: result.durationMs,
        ttftMs: firstTokenAt === null ? null : firstTokenAt - startedAt,
        model: failover.lastUsed()?.modelName ?? params.primaryModelName,
        switched: failover.switched(),
        attempts: failover.attemptCount(),
        pending: result.stale,
        staleReason: result.staleReason,
      });
      hub.finish(params.generationId);
    } catch (error) {
      const code = errorCodeOf(error);
      const message = errorMessageOf(error);
      logger.error('章节生成失败', {
        generationId: params.generationId,
        chapterId: params.chapterId,
        code,
        err: message,
      });
      await chapterStore.finishGeneration(params.generationId, 'failed', code).catch(() => undefined);
      await chapterStore.resetChapterAfterGeneration(params.chapterId).catch(() => undefined);
      // 失败/中断产物落恢复候选，不进入草稿（PRD FR-16）。
      if (partial.trim() !== '') {
        await chapterStore
          .createRecoveryCandidate({
            workId: params.workId,
            chapterId: params.chapterId,
            generationId: params.generationId,
            kind: 'draft',
            partialText: partial,
            baseVersionId: params.baseVersionId,
            sourceHash: createHash('sha256').update(partial, 'utf8').digest('hex'),
          })
          .catch(() => undefined);
      }
      await repository.tasks
        .failStep(params.taskId, params.unitKey, { errorCode: code, message, resumeFrom: params.unitKey })
        .catch(() => undefined);
      await repository.tasks
        .pause(params.taskId, {
          errorCode: code,
          errorMessageJson: {
            inputSummary: `章节 ${params.chapterId}`,
            actionsTaken: '本章未提交，前序版本保留',
            failureReason: `${code}: ${message}`,
            resumeFrom: params.unitKey,
            attempt: 1,
            errorCode: code,
          },
        })
        .catch(() => undefined);

      if (!metaPublished) {
        hub.publish(params.generationId, 'meta', {
          generationId: params.generationId,
          chapterId: params.chapterId,
          model: params.primaryModelName ?? failover.model,
          mode: params.primaryMode,
          promptBundleHash: null,
          pipeline: null,
          budget: { limitMicro: '0', usedMicro: '0' },
        });
      }
      hub.publish(params.generationId, 'error', {
        code,
        message,
        retryable: isRetryable(code),
        taskId: params.taskId,
        attempt: failover.attemptCount() > 0 ? failover.attemptCount() : 1,
        ...(failover.switched() && failover.lastUsed() !== null
          ? { fallbackModel: failover.lastUsed()?.modelName }
          : {}),
      });
      hub.finish(params.generationId);
    } finally {
      // 无论成功/失败/取消都放租约：漏放会让后续所有本机任务永远排队
      writerLease?.release();
    }
  }

  async function startGeneration(
    chapterId: string,
    input: {
      autonomy?: string;
      idempotencyKey?: string;
      promptOverrides?: Partial<Record<PromptLayerCode, string>>;
    },
  ): Promise<StartGenerationResult> {
    const chapterStore = requireStore();
    const authoringStore = requireAuthoring();
    const chapter = await chapterStore.getChapter(chapterId);
    if (chapter === null) throw notFoundError(`章节 ${chapterId} 不存在`);

    const settings = await authoringStore.getAppSettings();
    if (settings.exfiltrationAck !== true) {
      throw new ApiError(
        409,
        'E_EXFIL_UNACKED',
        '尚未确认「原文将发送至模型服务商」，请先在设置-数据页确认出域范围',
        { actionUrl: '/settings/data' },
      );
    }
    const l2 = await authoringStore.getLatestConfirmedOutline(chapter.workId, 'L2');
    if (l2 === null) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '章纲尚未确认，不能发起章节生成', {
        nextAction: '确认 L2 章纲',
        actionUrl: `/works/${chapter.workId}/outline`,
      });
    }
    // 预算门禁（S2-API-02）：action=pause 且预计超限 → 409，不取消已完成章。
    await requireBudget().assertCanStart(chapter.workId, {
      unitLabel: `第 ${String(chapter.chapterNo)} 章`,
    });
    const resolvedModel = await gatewayForGeneration();

    // 上一次生成失败后 task 会 paused；ux_active_task 会挡住重试，先清掉同作品 paused 的章任务。
    await chapterStore.cancelPausedChapterTasks(chapter.workId);

    const bucket = Math.floor(Date.now() / 300_000);
    const dedupeKey =
      input.idempotencyKey === undefined || input.idempotencyKey.trim() === ''
        ? null
        : `${input.idempotencyKey.trim()}#${String(bucket)}`;

    const created = await chapterStore.createChapterGeneration({
      workId: chapter.workId,
      chapterId,
      ...(input.autonomy === undefined ? {} : { autonomyMode: input.autonomy }),
      mode: resolvedModel.primaryMode,
      dedupeKey,
      baseVersionId: chapter.currentVersionId,
      modelId: resolvedModel.primaryModelId,
    });
    hub.ensure(created.generationId);
    if (!created.deduped) {
      track(
        (async () => {
          await runGeneration({
            generationId: created.generationId,
            taskId: created.taskId,
            unitKey: created.unitKey,
            chapterId,
            workId: chapter.workId,
            baseVersionId: chapter.currentVersionId,
            candidates: resolvedModel.candidates,
            prices: resolvedModel.prices,
            primaryModelId: resolvedModel.primaryModelId,
            primaryMode: resolvedModel.primaryMode,
            primaryModelName: resolvedModel.primaryModelName,
            ...(input.promptOverrides === undefined ? {} : { promptOverrides: input.promptOverrides }),
          });
          // 单章任务在这一章写完时就收口；批量由 runBatch 等整批跑完再收口。
          await requireRepos()
            .tasks.complete(created.taskId)
            .catch(() => undefined);
        })(),
        created.taskId,
      );
    }
    return { generationId: created.generationId, taskId: created.taskId, deduped: created.deduped };
  }

  /**
   * 批量的串行执行体：每章开始前重读一次任务，再决定要不要发起模型调用。
   *
   * 单章失败时 `runGeneration` 已把任务置 paused 并写好续跑游标，下一轮判据自然停手，
   * 所以这里不再另造「连错 N 章才停」的熔断——两套停手判据同时存在只会互相打架。
   */
  async function runBatch(params: {
    taskId: string;
    workId: string;
    units: readonly ChapterBatchUnit[];
    /** 三态见函数注释：undefined=章内按频率巡检；true=本执行体接管巡检并自动修订；false=批量期间不巡检。 */
    autoAudit?: boolean;
    auditEvery?: number;
  }): Promise<void> {
    const chapterStore = requireStore();
    const repository = requireRepos();

    const auditManaged = params.autoAudit !== undefined;
    const auditOn = auditManaged && params.autoAudit === true;
    const auditEvery = Math.max(1, Math.trunc(params.auditEvery ?? 5));
    const batchStartNo = params.units[0]?.chapterNo ?? 1;
    let doneCount = 0;

    for (const unit of params.units) {
      const stop = batchStopFor(await repository.tasks.getById(params.taskId).catch(() => null));
      if (stop !== 'continue') {
        if (stop === 'pause') {
          // requestPause 只置 pause_requested，「落 paused」按契约归执行器（TasksRepository 注释）。
          // 不在这里收口，任务中心会一直显示还在跑，续跑游标也没有落点。
          await repository.tasks
            .pause(params.taskId, {
              errorCode: 'E_USER_PAUSED',
              errorMessageJson: {
                inputSummary: `批量生成停在第 ${String(unit.chapterNo)} 章之前`,
                actionsTaken: '已写完的章保留，未开始的章已退回原状态',
                failureReason: '作者暂停',
                resumeFrom: unit.unitKey,
                attempt: 1,
                errorCode: 'E_USER_PAUSED',
              },
            })
            .catch(() => undefined);
        }
        await chapterStore
          .releaseBatchPendingUnits(params.taskId, stop === 'cancel' ? 'user_cancelled' : 'user_paused')
          .catch(() => 0);
        return;
      }
      let resolved;
      try {
        resolved = await gatewayForGeneration();
        // 预算逐章门禁：批量启动时一次预估盖不住 N 章的真实花费（PRD EX-18 按暂停策略）。
        await requireBudget().assertCanStart(params.workId, {
          unitLabel: `第 ${String(unit.chapterNo)} 章`,
        });
      } catch (error: unknown) {
        await repository.tasks
          .pause(params.taskId, {
            errorCode: errorCodeOf(error),
            errorMessageJson: {
              failureReason: errorMessageOf(error),
              resumeFrom: unit.unitKey,
              attempt: 1,
              errorCode: errorCodeOf(error),
            },
          })
          .catch(() => undefined);
        await chapterStore.releaseBatchPendingUnits(params.taskId, 'user_paused').catch(() => 0);
        return;
      }
      await runGeneration({
        generationId: unit.generationId,
        taskId: params.taskId,
        unitKey: unit.unitKey,
        chapterId: unit.chapterId,
        workId: params.workId,
        baseVersionId: unit.baseVersionId,
        candidates: resolved.candidates,
        prices: resolved.prices,
        primaryModelId: resolved.primaryModelId,
        primaryMode: resolved.primaryMode,
        primaryModelName: resolved.primaryModelName,
        ...(auditManaged ? { skipAudit: true } : {}),
      });
      doneCount += 1;
      // 每 N 章的质量闸：强制巡检本批窗口，发现问题时自动出待合并修订稿。
      if (auditOn && doneCount % auditEvery === 0) {
        await batchAuditStep({
          workId: params.workId,
          taskId: params.taskId,
          fromChapter: batchStartNo,
          toChapter: unit.chapterNo,
          units: params.units,
        });
      }
    }

    // 收尾巡检：整批正常跑完（没有停手退出）再扫一次全窗口，把最后不满 N 章的尾巴也盖住。
    if (auditOn) {
      await batchAuditStep({
        workId: params.workId,
        taskId: params.taskId,
        fromChapter: batchStartNo,
        toChapter: params.units[params.units.length - 1]?.chapterNo ?? batchStartNo,
        units: params.units,
      });
    }

    const final = await repository.tasks.getById(params.taskId).catch(() => null);
    if (final !== null && final.status === 'running') {
      await repository.tasks.complete(params.taskId).catch(() => undefined);
    }
  }

  /**
   * 批量期间的质量闸：强制巡检 [fromChapter, toChapter] 窗口。
   *
   * 发现问题时对**本批次内**的章自动生成「待合并修订稿」：产物永远待合并
   * （plot-invariant-v1 把关、作者逐段确认），绝不自动覆盖正文；
   * 巡检或修订的任何失败都只降级成日志，绝不影响批量继续写章。
   */
  async function batchAuditStep(input: {
    workId: string;
    taskId: string;
    fromChapter: number;
    toChapter: number;
    units: readonly ChapterBatchUnit[];
  }): Promise<void> {
    const unitByNo = new Map(input.units.map((unit) => [unit.chapterNo, unit]));
    let outcome: Awaited<ReturnType<PipelineRuntime['runAudit']>>;
    try {
      outcome = await requirePipeline().runAudit({
        workId: input.workId,
        chapterNo: input.toChapter,
        wordCount: 0,
        force: true,
        fromChapter: input.fromChapter,
        toChapter: input.toChapter,
      });
    } catch (error: unknown) {
      logger.warn('批量期间巡检失败（不影响生成）', { err: errorMessageOf(error) });
      return;
    }
    if (!outcome.ran || outcome.issueCount === 0) return;
    // 修订只瞄准本批次写出来的章：更早的章不在这一批的产物里，留给人工处理。
    const targets = [...outcome.crossChapterRefs].filter((no) => unitByNo.has(no)).slice(0, 10);
    for (const chapterNo of targets) {
      const unit = unitByNo.get(chapterNo);
      if (unit === undefined) continue;
      try {
        // runtime.reviseChapterStyle 是异步解引用：batchAuditStep 跑起来时对象早已构造完成。
        await runtime.reviseChapterStyle(unit.chapterId, {
          mode: 'auto',
          styleHints: [
            `全书巡检在本章发现一致性问题（共 ${String(outcome.issueCount)} 处）：${outcome.summary ?? '请保持与前文一致'}`,
          ],
        });
      } catch (error: unknown) {
        // plot-invariant 拒绝（E_PLOT_CHANGED）或修订模型失败都只降级：问题留在 consistency_issues 里人工处理。
        logger.warn('批量巡检的自动修订未产出', {
          chapterNo,
          err: errorMessageOf(error),
        });
      }
    }
  }

  /**
   * 续跑一个暂停/失败的批量任务（2026-11-08 修）。
   *
   * 用户现场：暂停 → 退出程序 → 重启 → 点「继续」→ 一小段时间后自动暂停。
   * 根因：`controlTask('resume')` 只把状态改回 running，**没有任何执行体被唤起**
   * （批量执行体只活在发起它的进程里；wake 队列没有消费者），心跳停在 resume 那一刻，
   * 60 秒后对账（reconcileTick 步骤 b）按 `E_QUEUE_LOST` 把它改成 paused。
   *
   * 正确的续跑 = **重新发起剩余章**：剩余 = 原任务 payload.chapterNos − 已有正文的章。
   * 旧任务作废并注明被新批接替；巡检偏好沿用原 payload。
   */
  async function resumeBatchTask(taskId: string): Promise<{
    readonly taskId: string;
    readonly queued: readonly { readonly chapterNo: number; readonly generationId: string }[];
    readonly deduped: boolean;
    readonly previousTaskId: string;
    readonly resumedChapterNos: readonly number[];
  }> {
    const chapterStore = requireStore();
    const detail = await chapterStore.getTaskDetail(taskId);
    if (detail === null) throw notFoundError(`任务 ${taskId} 不存在`);
    const task = detail.task;
    if (task.type !== 'chapter_write_batch') {
      throw validationError('只有批量写章任务支持续跑');
    }
    if (!['paused', 'failed'].includes(task.status)) {
      throw new ApiError(409, 'E_STATE_CONFLICT', `任务当前是 ${task.status}，只有已暂停/失败的任务能继续`, {
        nextAction: '等当前章跑完，或取消后重新发起',
      });
    }
    const payload = (task.payload ?? {}) as Record<string, unknown>;
    const planned = Array.isArray(payload['chapterNos'])
      ? payload['chapterNos'].filter((item): item is number => Number.isInteger(item))
      : detail.steps
          .filter((step) => /^ch-\d+$/u.test(step.unitKey))
          .map((step) => Number(step.unitKey.slice(3)));
    const inspected = await chapterStore.inspectBatchChapters(task.workId, planned);
    const remaining = remainingBatchChapterNos({
      plannedChapterNos: planned,
      textedChapterNos: inspected.filter((row) => row.hasBody).map((row) => row.chapterNo),
    });
    if (remaining.length === 0) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '这批章都已经有正文了，没有可续跑的章', {
        nextAction: '无需继续',
      });
    }
    // 旧任务作废：留着会让新批撞上「本作品这一批还在跑」的 409。
    await chapterStore.controlTask(task.id, 'cancel').catch(() => undefined);
    const started = await startBatchGeneration(task.workId, {
      chapterNos: remaining,
      ...(typeof payload['autoAudit'] === 'boolean' ? { autoAudit: payload['autoAudit'] } : {}),
      ...(Number.isInteger(payload['auditEvery']) ? { auditEvery: Number(payload['auditEvery']) } : {}),
    });
    return { ...started, previousTaskId: task.id, resumedChapterNos: remaining };
  }

  async function startBatchGeneration(
    workId: string,
    input: {
      chapterNos: readonly number[];
      autonomy?: string;
      idempotencyKey?: string;
      autoAudit?: boolean;
      auditEvery?: number;
    },
  ): Promise<{
    readonly taskId: string;
    readonly queued: readonly { readonly chapterNo: number; readonly generationId: string }[];
    readonly deduped: boolean;
  }> {
    const chapterStore = requireStore();
    const authoringStore = requireAuthoring();

    const work = await authoringStore.getWork(workId);
    if (work === null) throw notFoundError(`作品 ${workId} 不存在`);

    // 先 inspect 再 plan：断档放行需要知道**断档章**有没有正文，所以 inspect 按
    // min..max 全区间查，而不是只查选中的章号（中间章不在选择列表里，但决定能不能跳）。
    const rawNos = [...new Set(input.chapterNos.filter((no) => Number.isInteger(no) && no >= 1))].sort(
      (a, b) => a - b,
    );
    const rangeNos: number[] = [];
    if (rawNos.length > 0) {
      for (let no = rawNos[0] as number; no <= (rawNos[rawNos.length - 1] as number); no += 1) {
        rangeNos.push(no);
      }
    }
    const inspected = await chapterStore.inspectBatchChapters(workId, rangeNos);
    const plan = planBatchChapters({
      chapterNos: input.chapterNos,
      // 缺章要报「还不存在」而不是「没有正文」：inspect 全区间返回的就是已建的章。
      knownChapterNos: inspected.map((row) => row.chapterNo),
      textedChapterNos: inspected.filter((row) => row.hasBody).map((row) => row.chapterNo),
    });
    if (!plan.ok) throw validationError(plan.reason);
    const chapterNos = plan.chapterNos;

    const settings = await authoringStore.getAppSettings();
    if (settings.exfiltrationAck !== true) {
      throw new ApiError(409, 'E_EXFIL_UNACKED', '尚未确认「原文将发送至模型服务商」，请先在设置-数据页确认出域范围', {
        actionUrl: '/settings/data',
      });
    }
    const l2 = await authoringStore.getLatestConfirmedOutline(workId, 'L2');
    if (l2 === null) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '章纲尚未确认，不能发起批量生成', {
        nextAction: '确认 L2 章纲',
        actionUrl: `/works/${workId}/outline`,
      });
    }

    const idByNo = new Map(inspected.map((row) => [row.chapterNo, row.chapterId]));
    const chapterIds = chapterNos.map((no) => {
      const id = idByNo.get(no);
      if (id === undefined) throw validationError(`第 ${String(no)} 章还不存在，先按章纲补齐章节`);
      return id;
    });
    const withOutline = inspected.filter((row) => row.hasOutline).map((row) => row.chapterNo);
    const noOutline = missingOutlineChapters(chapterNos, withOutline);
    if (noOutline.length > 0) {
      throw new ApiError(
        409,
        'E_STATE_CONFLICT',
        `第 ${noOutline.map(String).join('、')} 章缺章纲：批量生成要求范围内每章都有章纲`,
        { nextAction: '补齐章纲', actionUrl: `/works/${workId}/outline` },
      );
    }

    await requireBudget().assertCanStart(workId, {
      unitLabel: `第 ${String(chapterNos[0] ?? 1)}–${String(chapterNos[chapterNos.length - 1] ?? 1)} 章`,
    });
    const resolvedModel = await gatewayForGeneration();

    // 停在半途的旧批不会有人接手（retry 只清状态），先作废它，否则新批永远 409。
    await chapterStore.cancelPausedBatchTasks(workId);

    const bucket = Math.floor(Date.now() / 300_000);
    const dedupeKey =
      input.idempotencyKey === undefined || input.idempotencyKey.trim() === ''
        ? null
        : `${input.idempotencyKey.trim()}#${String(bucket)}`;

    const auditEvery =
      input.auditEvery === undefined ? undefined : Math.max(1, Math.min(50, Math.trunc(input.auditEvery)));
    const auditManaged = input.autoAudit !== undefined;

    const created = await chapterStore.createChapterBatchGeneration({
      workId,
      chapterIds,
      ...(input.autonomy === undefined ? {} : { autonomyMode: input.autonomy }),
      mode: resolvedModel.primaryMode,
      modelId: resolvedModel.primaryModelId,
      ...(dedupeKey === null ? {} : { dedupeKey }),
      ...(auditManaged ? { autoAudit: input.autoAudit === true } : {}),
      ...(auditEvery === undefined ? {} : { auditEvery }),
    });
    for (const unit of created.units) hub.ensure(unit.generationId);
    if (!created.deduped) {
      track(
        runBatch({
          taskId: created.taskId,
          workId,
          units: created.units,
          ...(auditManaged ? { autoAudit: input.autoAudit === true } : {}),
          ...(auditEvery === undefined ? {} : { auditEvery }),
        }),
        created.taskId,
      );
    }
    return {
      taskId: created.taskId,
      queued: created.units.map((unit) => ({ chapterNo: unit.chapterNo, generationId: unit.generationId })),
      deduped: created.deduped,
    };
  }

  /** 用量快照（成本看板唯一算法：getUsage 与 getStats 共用，禁止两套）。 */
  async function usageSnapshot(
    workId: string,
    range?: { from?: Date; to?: Date },
  ): Promise<Record<string, unknown>> {
    const repo = requireRepos();
    const [totals, byRole, byModel, budget] = await Promise.all([
      repo.usage.aggregate(workId, range),
      repo.usage.aggregateByRole(workId, range),
      repo.usage.aggregateByModel(workId, range),
      requireBudget().snapshot(workId),
    ]);
    const view = (item: {
      tokensIn: number;
      tokensOut: number;
      cacheHitTokens: number;
      cacheMissTokens: number;
      costMicro: bigint;
      calls: number;
    }): Record<string, unknown> => ({
      tokensIn: item.tokensIn,
      tokensOut: item.tokensOut,
      cacheHitTokens: item.cacheHitTokens,
      cacheMissTokens: item.cacheMissTokens,
      costMicro: item.costMicro.toString(),
      calls: item.calls,
    });

    // 缓存节省 = Σ 命中 token ×（未命中价 − 命中价）/ 1e6（按当前价目表，单模型单独算）。
    let cacheSavingsMicro = 0n;
    for (const item of byModel) {
      if (item.cacheHitTokens <= 0 || item.modelName === null) continue;
      const price = await repo.prices.resolve(item.modelName, new Date()).catch(() => null);
      if (price === null || price.cacheHitInputPer1mMicro === null) continue;
      const delta = price.inputPer1mMicro - price.cacheHitInputPer1mMicro;
      if (delta > 0n) {
        cacheSavingsMicro += (BigInt(item.cacheHitTokens) * delta) / 1_000_000n;
      }
    }

    return {
      totals: view(totals),
      byRole: byRole.map((item) => ({ role: item.role, ...view(item) })),
      byModel: byModel.map((item) => ({
        modelId: item.modelId,
        modelName: item.modelName,
        ...view(item),
      })),
      budget: budgetView(budget),
      cacheSavingsMicro: cacheSavingsMicro.toString(),
    };
  }

  async function failAbTask(taskId: string, unitKey: string, error: unknown): Promise<void> {
    const repos = requireRepos();
    await repos.tasks
      .failStep(taskId, unitKey, { errorCode: errorCodeOf(error), message: errorMessageOf(error) })
      .catch(() => undefined);
    const current = await repos.tasks.getById(taskId).catch(() => null);
    if (current !== null && current.status !== 'failed' && current.status !== 'completed') {
      await repos.tasks.updateStatus(taskId, current.rowVersion, 'failed').catch(() => undefined);
    }
  }

  /** 等待生成结束（A/B 串行执行用；失败/超时返回 null）。 */
  async function waitGeneration(id: string, timeoutMs = 180_000): Promise<GenerationDetailRecord | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const generation = await requireStore().getGeneration(id).catch(() => null);
      if (generation === null) return null;
      if (['completed', 'failed', 'aborted'].includes(generation.status)) return generation;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }

  /** A/B：同一章用两个提示词版本各生成一次（A 先提交，B 随后覆盖为当前版本）。 */
  async function runAbJob(input: {
    readonly taskId: string;
    readonly abTestId: string;
    readonly chapterId: string;
    readonly versionA: string;
    readonly versionB: string;
  }): Promise<void> {
    const repos = requireRepos();
    const prompts = requirePrompt();
    try {
      await repos.tasks.start(input.taskId);
      await repos.tasks.startStep(input.taskId, 'a');
      const a = await startGeneration(input.chapterId, { promptOverrides: { L4: input.versionA } });
      const aDone = await waitGeneration(a.generationId);
      if (aDone === null) throw new Error('A 版本生成超时或失败');
      await prompts.setAbGenerations(input.abTestId, { a: a.generationId });

      await repos.tasks.startStep(input.taskId, 'b');
      const b = await startGeneration(input.chapterId, { promptOverrides: { L4: input.versionB } });
      const bDone = await waitGeneration(b.generationId);
      if (bDone === null) throw new Error('B 版本生成超时或失败');
      await prompts.setAbGenerations(input.abTestId, { b: b.generationId });
      await repos.tasks.complete(input.taskId);
    } catch (error) {
      await failAbTask(input.taskId, 'a', error).catch(() => undefined);
    }
  }

  /** 问题指纹（S2-AI-03）：同维度+原文+双方依据 → 稳定 key，用于去重与忽略回流。 */
  function issueKeyOf(input: {
    readonly dimension: string;
    readonly quote?: string | null;
    readonly evidence: Record<string, unknown>;
  }): string {
    const left = typeof input.evidence.left === 'string' ? input.evidence.left : '';
    const right = typeof input.evidence.right === 'string' ? input.evidence.right : '';
    return createHash('sha256')
      .update(`${input.dimension}|${input.quote ?? ''}|${left}|${right}`, 'utf8')
      .digest('hex')
      .slice(0, 32);
  }

  /** 文风风险审查项指纹（S3-AI-03；架构 §8.5.1）：同版本同区间同 kind → 同键，忽略后不再重复提示。 */
  function styleIssueKeyOf(input: {
    readonly chapterId: string;
    readonly versionId: string | null;
    readonly kind: string;
    readonly span: readonly [number, number];
  }): string {
    return createHash('sha256')
      .update(
        `${input.chapterId}|${input.versionId ?? ''}|${AI_STYLE_VERSION}|${input.kind}|${String(input.span[0])}|${String(input.span[1])}`,
        'utf8',
      )
      .digest('hex')
      .slice(0, 32);
  }

  interface LlmLayerOutcome {
    readonly status: 'completed' | 'skipped';
    readonly reason?: string;
    readonly detected: number;
    readonly created: number;
    readonly skippedIgnored: number;
    readonly issues: readonly Record<string, unknown>[];
  }

  /**
   * 单章语义校验（LLM 层）：只报不改；同一问题指纹已忽略时跳过。
   * 网关缺失 → skipped('not_configured')，不阻断任何流程。
   */
  async function runLlmLayer(input: {
    readonly workId: string;
    readonly chapterId: string;
    readonly chapterNo: number;
    readonly versionId?: string | null;
    readonly chapterText: string;
  }): Promise<LlmLayerOutcome> {
    const gateway =
      options.llmCheckerGatewayFactory === undefined
        ? null
        : await options.llmCheckerGatewayFactory();
    if (gateway === null) {
      return { status: 'skipped', reason: 'not_configured', detected: 0, created: 0, skippedIgnored: 0, issues: [] };
    }

    const authoringStore = requireAuthoring();
    const chapterStore = requireStore();
    const bible = await authoringStore.getLatestBible(input.workId).catch(() => null);
    const digestParts: string[] = [];
    if (bible !== null) {
      const characters = bible.characters
        .slice(0, 30)
        .map((item) => `${item.name}：${item.role ?? ''}/${item.identity ?? ''}/${item.traits ?? ''}${item.notes === null ? '' : `/${item.notes}`}`);
      const worlds = bible.world.slice(0, 20).map((item) => `${item.name}：${item.rule ?? ''}${item.taboo === null ? '' : `；禁忌：${item.taboo}`}`);
      if (characters.length > 0) digestParts.push(`【人物】\n${characters.join('\n')}`);
      if (worlds.length > 0) digestParts.push(`【世界规则】\n${worlds.join('\n')}`);
    }
    const previous =
      input.chapterNo > 1
        ? await chapterStore.getChapterBodyByNo(input.workId, input.chapterNo - 1).catch(() => null)
        : null;

    const result = await runLlmConsistencyCheck({
      gateway,
      chapterNo: input.chapterNo,
      chapterText: input.chapterText,
      bibleDigest: digestParts.join('\n\n'),
      previousExcerpt: previous === null ? null : previous.body.slice(-800),
    });
    if (result.status === 'skipped') {
      return {
        status: 'skipped',
        reason: result.errorCode ?? 'skipped',
        detected: 0,
        created: 0,
        skippedIgnored: 0,
        issues: [],
      };
    }

    const ignored = new Set(await chapterStore.listIgnoredIssueKeys(input.workId, 'llm'));
    const mapped = result.issues.map((issue) => {
      const key = issueKeyOf(issue);
      return {
        key,
        input: {
          workId: input.workId,
          chapterId: input.chapterId,
          versionId: input.versionId ?? null,
          dimension: issue.dimension,
          severity: issue.severity,
          quote: issue.quote,
          evidence: issue.evidence as unknown as Record<string, unknown>,
          detector: 'llm' as const,
          detectorVersion: LLM_CHECK_DETECTOR_VERSION,
          issueKey: key,
        },
      };
    });
    const admitted = mapped.filter((item) => !ignored.has(item.key));
    const created =
      admitted.length === 0
        ? 0
        : await chapterStore.createConsistencyIssues(admitted.map((item) => item.input));

    return {
      status: 'completed',
      detected: result.issues.length,
      created,
      skippedIgnored: mapped.length - admitted.length,
      issues: admitted.map((item, index) => ({
        id: `llm-${String(index)}`,
        dimension: item.input.dimension,
        severity: item.input.severity,
        quote: item.input.quote,
        evidence: item.input.evidence,
        issueKey: item.key,
      })),
    };
  }

  /**
   * 任务卡视图（S2-UI-03）：当前章 / 已完成字数 / ETA。
   * ETA = 剩余章数 × 近 3 章平均 duration_ms；样本不足或最大偏差 >50% → etaReliable=false（前端显示「计算中」）。
   */
  async function taskViewOf(item: TaskSummaryRecord): Promise<Record<string, unknown>> {
    let currentChapterNo: number | null = null;
    const matched = item.currentUnit?.match(/^ch-(\d+)$/u);
    if (matched !== null && matched !== undefined) {
      currentChapterNo = Number(matched[1]);
    } else if (typeof item.payload?.chapterNo === 'number') {
      currentChapterNo = item.payload.chapterNo;
    }

    if (pool === null) {
      return {
        id: item.id,
        workId: item.workId,
        workTitle: item.workTitle ?? null,
        type: item.type,
        status: item.status,
        doneUnits: item.doneUnits,
        totalUnits: item.totalUnits,
        currentUnit: item.currentUnit,
        currentChapterNo,
        wordsDone: 0,
        remainingUnits: Math.max(0, item.totalUnits - item.doneUnits),
        etaMs: null,
        etaReliable: false,
        errorCode: item.errorCode,
        errorMessageJson: item.errorMessageJson,
        startedAt: item.startedAt,
        pausedAt: item.pausedAt,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      };
    }
    const executor = pool;
    const words = await executor
      .query<{ total: number }>(
        `SELECT COALESCE(SUM(v.word_count), 0)::int AS total
           FROM task_steps s JOIN chapter_versions v ON v.id = s.result_version_id
          WHERE s.task_id = $1 AND s.status = 'done'`,
        [item.id],
      )
      .catch(() => ({ rows: [{ total: 0 }] }));

    const durations = await executor
      .query<{ duration_ms: number }>(
        `SELECT duration_ms FROM generations
          WHERE work_id = $1 AND kind = 'chapter' AND status = 'completed' AND duration_ms IS NOT NULL
          ORDER BY created_at DESC LIMIT 3`,
        [item.workId],
      )
      .catch(() => ({ rows: [] as { duration_ms: number }[] }));

    const remaining = Math.max(0, item.totalUnits - item.doneUnits);
    const samples = durations.rows.map((row) => row.duration_ms);
    let etaMs: number | null = null;
    let etaReliable = false;
    if (samples.length >= 3 && remaining > 0) {
      const avg = samples.reduce((sum, value) => sum + value, 0) / samples.length;
      const maxDeviation = Math.max(...samples.map((value) => Math.abs(value - avg)));
      etaReliable = avg > 0 && maxDeviation / avg <= 0.5;
      etaMs = Math.round(remaining * avg);
    }

    return {
      id: item.id,
      workId: item.workId,
      workTitle: item.workTitle ?? null,
      type: item.type,
      status: item.status,
      doneUnits: item.doneUnits,
      totalUnits: item.totalUnits,
      currentUnit: item.currentUnit,
      currentChapterNo,
      wordsDone: words.rows[0]?.total ?? 0,
      remainingUnits: remaining,
      etaMs,
      etaReliable,
      errorCode: item.errorCode,
      errorMessageJson: item.errorMessageJson,
      startedAt: item.startedAt,
      pausedAt: item.pausedAt,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  // 生成链路需要在章节 done 之前回调本对象上的旁路方法（文风风险 / 定向修订），
  // 因此先具名，再返回；调用发生在异步任务里，此时 runtime 已初始化。
  const runtime: ChapterRuntime = {
    store,
    hub,

    async listChapters(workId, input) {
      const result = await requireStore().listChapters(workId, input);
      const byVolume = new Map<number, number>();
      for (const chapter of result.items) {
        byVolume.set(chapter.volumeNo, (byVolume.get(chapter.volumeNo) ?? 0) + 1);
      }
      return {
        items: result.items,
        volumes: [...byVolume.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([volumeNo, chapterCount]) => ({ volumeNo, chapterCount })),
        nextCursor: result.nextCursor,
      };
    },

    async getChapter(id) {
      const detail = await requireStore().getChapterDetail(id);
      if (detail === null) throw notFoundError(`章节 ${id} 不存在`);
      return detail as unknown as Record<string, unknown>;
    },

    async createChapter(input) {
      const workId = String(input.workId ?? input.work_id ?? '');
      if (workId === '') throw validationError('workId 必传');
      const chapterNo =
        input.chapterNo === undefined ? undefined : Number(input.chapterNo);
      if (chapterNo !== undefined && (!Number.isInteger(chapterNo) || chapterNo < 1)) {
        throw validationError('chapterNo 必须是正整数');
      }
      return requireStore().createChapter({
        workId,
        ...(chapterNo === undefined ? {} : { chapterNo }),
        ...(input.title === undefined ? {} : { title: typeof input.title === 'string' ? input.title : null }),
        ...(input.volumeNo === undefined ? {} : { volumeNo: Number(input.volumeNo) }),
        ...(input.orderIndex === undefined ? {} : { orderIndex: Number(input.orderIndex) }),
        ...(typeof input.outlineChapterId === 'string' ? { outlineChapterId: input.outlineChapterId } : {}),
      }) as unknown as Record<string, unknown>;
    },

    async updateChapter(id, rowVersion, patch) {
      if (!Number.isInteger(rowVersion) || rowVersion < 0) {
        throw validationError('row_version 必传且必须是非负整数');
      }
      const clean: Record<string, unknown> = {};
      for (const key of ['title', 'volumeNo', 'orderIndex'] as const) {
        if (patch[key] !== undefined) clean[key] = patch[key];
      }
      if (Object.keys(clean).length === 0) throw validationError('没有可更新的字段');
      return requireStore().updateChapter(id, rowVersion, clean as never) as unknown as Record<string, unknown>;
    },

    async saveVersion(chapterId, input) {
      const body = typeof input.body === 'string' ? input.body : '';
      if (body.trim() === '') throw validationError('body 不能为空');
      const origin = input.origin === 'mixed' || input.origin === 'import' ? input.origin : 'human';
      const expected =
        input.row_version === undefined
          ? undefined
          : Number(input.row_version);
      if (expected !== undefined && (!Number.isInteger(expected) || expected < 0)) {
        throw validationError('row_version 必须是非负整数');
      }
      const saved = await requireStore().saveVersion({
        chapterId,
        body,
        origin,
        ...(expected === undefined ? {} : { expectedRowVersion: expected }),
      });
      return saved as unknown as Record<string, unknown>;
    },

    async listVersions(chapterId) {
      const chapter = await requireStore().getChapter(chapterId);
      if (chapter === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const versions = await requireStore().listVersionDetails(chapterId);
      return {
        items: versions.map((version) => ({
          id: version.id,
          versionNo: version.versionNo,
          wordCount: version.wordCount,
          wordCountUnit: version.wordCountUnit ?? 'cjk-v1',
          state: version.state ?? 'normal',
          origin: version.origin,
          createdAt: version.createdAt,
          isCurrent: version.id === chapter.currentVersionId,
          isAdopted: version.id === chapter.adoptedVersionId,
        })),
      };
    },

    async getVersion(id) {
      const version = await requireStore().getVersion(id);
      if (version === null) throw notFoundError(`版本 ${id} 不存在`);
      return version as unknown as Record<string, unknown>;
    },

    async rollback(chapterId, versionId) {
      if (versionId === '') throw validationError('versionId 必传');
      const result = await requireStore().rollback(chapterId, versionId);
      // S2-AI-05：回退到本章后，后续有正文的章节标 stale 并列出数量。
      const stale = await requireStore().markChaptersStaleAfter(
        result.chapter.workId,
        result.chapter.chapterNo,
        'chapter_rollback',
      );
      return {
        version: result.version,
        chapter: result.chapter,
        staleChapters: stale,
        staleCount: stale.length,
      };
    },

    async adopt(chapterId, versionId) {
      return requireStore().adopt(chapterId, versionId) as unknown as Record<string, unknown>;
    },

    async adoptChapters(workId, chapterIds) {
      const ids = [...new Set(chapterIds.filter((id) => typeof id === 'string' && id.trim() !== ''))];
      if (ids.length === 0) throw validationError('chapterIds 必须是非空数组');
      if (ids.length > BATCH_ADOPT_MAX) {
        throw validationError(`单次最多批量采纳 ${String(BATCH_ADOPT_MAX)} 章`);
      }
      const result = await requireStore().adoptChapters({ workId, chapterIds: ids });
      return {
        adoptedCount: result.adopted.length,
        skippedCount: result.skipped.length,
        adopted: result.adopted.map((chapter) => ({
          id: chapter.id,
          chapterNo: chapter.chapterNo,
          status: chapter.status,
          wordCount: chapter.wordCount,
        })),
        skipped: result.skipped,
      };
    },

    async listPendingRevisions(chapterId) {
      const chapter = await requireStore().getChapter(chapterId);
      if (chapter === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const items = await requireStore().listPendingRevisions(chapterId);
      return {
        items: items.map((item) => ({
          id: item.id,
          versionNo: item.versionNo,
          body: item.body,
          wordCount: item.wordCount,
          wordCountUnit: item.wordCountUnit,
          origin: item.origin,
          generationId: item.generationId,
          createdAt: item.createdAt,
          baseVersionId: chapter.currentVersionId,
        })),
      };
    },

    async mergeRevision(chapterId, versionId, input) {
      if (versionId === '') throw validationError('versionId 必传');
      if (typeof input.body !== 'string' || input.body.trim() === '') {
        throw validationError('body 不能为空（合并结果必须含正文）');
      }
      const merged = await requireStore().mergeRevision({
        chapterId,
        sourceVersionId: versionId,
        body: input.body,
        ...(input.rowVersion === undefined ? {} : { expectedRowVersion: input.rowVersion }),
      });
      return {
        version: merged.version,
        chapter: merged.chapter,
        wordCountUnit: merged.version.wordCountUnit ?? 'cjk-v1',
      } as unknown as Record<string, unknown>;
    },

    async discardRevision(chapterId, versionId) {
      await requireStore().discardRevision(chapterId, versionId);
      return { discarded: true, versionId };
    },

    async createReviewSnapshot(chapterId, input) {
      const chapter = await requireStore().getChapter(chapterId);
      if (chapter === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const sourceVersionId = String(input.versionId ?? input.version_id ?? chapter.currentVersionId ?? '');
      if (sourceVersionId === '') throw validationError('versionId 必传（快照必须绑定源稿版本）');
      const rawItems = input.items;
      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        throw validationError('items 必须是非空数组');
      }
      const items = rawItems.map((raw, index) => {
        if (typeof raw !== 'object' || raw === null) throw validationError(`items[${String(index)}] 必须是对象`);
        const item = raw as Record<string, unknown>;
        const decision = item.decision;
        if (decision !== 'apply' && decision !== 'ignore' && decision !== 'waive') {
          throw validationError(`items[${String(index)}].decision 必须是 apply/ignore/waive`);
        }
        const origin = item.origin === 'author' ? 'author' : 'ai';
        const description = typeof item.description === 'string' ? item.description : '';
        if (origin === 'author' && description.trim() === '') {
          throw validationError(`items[${String(index)}] 作者意见不能为空`);
        }
        return {
          ...(typeof item.issueId === 'string' ? { issueId: item.issueId } : {}),
          ...(typeof item.dimension === 'string' ? { dimension: item.dimension } : {}),
          ...(typeof item.severity === 'string' ? { severity: item.severity } : {}),
          description,
          decision,
          origin,
        } as const;
      });
      const sourceReviewIds = Array.isArray(input.sourceReviewIds)
        ? input.sourceReviewIds.filter((id): id is string => typeof id === 'string')
        : [];
      const snapshot = await requireStore().createReviewSnapshot({
        workId: chapter.workId,
        chapterId,
        sourceVersionId,
        sourceReviewIds,
        items,
        guidance: typeof input.guidance === 'string' ? input.guidance : null,
      });
      return snapshot as unknown as Record<string, unknown>;
    },

    async listReviewSnapshots(chapterId) {
      const snapshots = await requireStore().listReviewSnapshots(chapterId);
      return { items: snapshots };
    },

    async listRecoveryCandidates(workId) {
      const items = await requireStore().listRecoveryCandidates(workId);
      return { items };
    },

    async resolveRecoveryCandidate(id, action) {
      return requireStore().resolveRecoveryCandidate(id, action) as unknown as Record<string, unknown>;
    },

    async getBudget(workId) {
      const work = await requireAuthoring().getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      return budgetView(await requireBudget().snapshot(workId));
    },

    async putBudget(workId, input) {
      const work = await requireAuthoring().getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const actionRaw = input.action ?? 'warn';
      if (actionRaw !== 'warn' && actionRaw !== 'pause') {
        throw validationError('action 必须是 warn/pause');
      }
      const limitMicro = parseLimitMicro(input);
      await requireRepos().budgets.upsert({ workId, limitMicro, action: actionRaw });
      return budgetView(await requireBudget().snapshot(workId));
    },

    async getUsage(workId, range) {
      const work = await requireAuthoring().getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      return usageSnapshot(workId, range);
    },

    async getStats(workId, input) {
      const work = await requireAuthoring().getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const range =
        input.from === undefined && input.to === undefined
          ? undefined
          : { ...(input.from === undefined ? {} : { from: input.from }), ...(input.to === undefined ? {} : { to: input.to }) };
      const [content, usage] = await Promise.all([
        requireStore().getWorkspaceStats({
          workId,
          ...(input.volumeNo === undefined ? {} : { volumeNo: input.volumeNo }),
          ...(input.from === undefined ? {} : { from: input.from }),
          ...(input.to === undefined ? {} : { to: input.to }),
        }),
        usageSnapshot(workId, range),
      ]);
      const densityValues = content.styleTrend.map((point) => point.clicheDensity);
      return {
        range: {
          from: input.from?.toISOString() ?? null,
          to: input.to?.toISOString() ?? null,
          volumeNo: input.volumeNo ?? null,
        },
        content: content.content,
        duration: content.duration,
        style: {
          clicheDensityAvg:
            densityValues.length === 0
              ? 0
              : Math.round((densityValues.reduce((sum, value) => sum + value, 0) / densityValues.length) * 10_000) / 10_000,
          trend: content.styleTrend.map((point) => ({
            chapterNo: point.chapterNo,
            charCount: point.charCount,
            negativeHits: point.negativeHits,
            clicheDensity: point.clicheDensity,
            createdAt: point.createdAt,
          })),
        },
        byVolume: content.byVolume,
        usage,
      };
    },

    async getWritingDaily(workId, input) {
      const record = await requireStore().getWritingDaily({
        workId,
        ...(input?.days === undefined ? {} : { days: input.days }),
      });
      return {
        points: record.points,
        todayWords: record.todayWords,
        streakDays: record.streakDays,
      };
    },

    async getProcessMetrics(workId, input) {
      const record = await requireStore().getProcessMetrics({
        workId,
        ...(input?.days === undefined ? {} : { days: input.days }),
        ...(input?.volumeNo === undefined ? {} : { volumeNo: input.volumeNo }),
      });
      // 只透出 UI 需要的字段；Date 统一转 ISO，避免各端自己猜格式
      return {
        daily: record.daily,
        hours: record.hours,
        chapters: record.chapters.map((chapter) => ({
          chapterNo: chapter.chapterNo,
          title: chapter.title,
          wordCount: chapter.wordCount,
          status: chapter.status,
          generations: chapter.generations,
          versions: chapter.versions,
          firstAt: chapter.firstAt?.toISOString() ?? null,
          lastAt: chapter.lastAt?.toISOString() ?? null,
        })),
        editRatio: record.editRatio.map((point) => ({
          chapterNo: point.chapterNo,
          ratio: point.ratio,
          at: point.at.toISOString(),
        })),
        targetLength: record.targetLength,
        writtenWords: record.writtenWords,
      };
    },

    async suggestSegment(chapterId, input) {
      const store = requireStore();
      const detail = await store.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);

      const mode = input?.mode as SuggestMode | undefined;
      if (mode === undefined || !SUGGEST_MODES.includes(mode)) {
        throw validationError('mode 必须是 next_beats/rewrite_dialogue/add_action');
      }
      const selection = String(input?.selection ?? '').trim();
      if (selection.length < 2) throw validationError('selection 至少 2 个字');
      if (selection.length > 1000) throw validationError('selection 最多 1000 字');

      const gateway = options.reviserGatewayFactory === undefined ? null : await options.reviserGatewayFactory();
      if (gateway === null) {
        throw new ApiError(503, 'E_KEY_MISSING', '未配置建议模型（revise 任务路由），无法给出局部建议', {
          actionUrl: '/settings/models',
        });
      }

      // 模板走版本库（作品 > 全局），缺失回落内置；渲染用 strict:false，缺变量不留占位符
      const fallback = L4_SUGGEST_TEMPLATES[mode].content;
      const template = await (async (): Promise<string> => {
        try {
          const { items } = await requirePrompt().listTemplates(detail.chapter.workId);
          const key = L4_SUGGEST_TEMPLATES[mode].key;
          const candidates = items.filter((item) => item.key === key);
          const chosen = candidates.find((item) => item.scope === 'work') ?? candidates.find((item) => item.scope === 'global');
          const content = chosen?.currentVersion?.content;
          return typeof content === 'string' && content.trim() !== '' ? content : fallback;
        } catch {
          return fallback;
        }
      })();

      const context = String(input?.context ?? '').trim().slice(-800);
      const content = renderTemplate(template, { selection, context }, { strict: false });
      const startedAt = Date.now();
      const result = await gateway.streamChat({
        messages: [
          { role: 'system', content: '你是小说写作助手。只输出要求的 JSON，不写解释。' },
          { role: 'user', content },
        ],
        temperature: 0.8,
      });
      const items = parseSuggestionItems(result.text);
      if (items.length === 0) {
        throw new ApiError(502, 'E_SUGGEST_EMPTY', '模型没有给出可用建议，请重试');
      }
      // 刻意不建 generations 行、不写 chapter_versions：建议只是候选，采纳时才落版本
      return { mode, items, durationMs: Date.now() - startedAt };
    },

    async runProofread(chapterId) {
      const store = requireStore();
      const detail = await store.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const version = detail.currentVersion;
      if (version === null || version.body.trim() === '') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '本章还没有正文，先写一点再校对');
      }
      const workId = detail.chapter.workId;
      // 口头禅词表来自作者自己的其它章节；取不到就只跑前三类检查
      const siblings = await store
        .listRecentChapterBodies({ workId, excludeChapterId: chapterId, limit: 30 })
        .catch(() => [] as string[]);
      const petPhrases = learnPetPhrases(siblings);
      const issues = detectProofreadIssues(version.body, { petPhrases });
      const ignored = new Set(
        await store.listIgnoredStyleIssueKeys(workId, PROOFREAD_DETECTOR).catch(() => [] as string[]),
      );
      const inputs = issues
        .map((issue) => ({
          workId,
          chapterId,
          versionId: version.id,
          kind: issue.kind,
          severity: issue.severity,
          spanStart: issue.spanStart,
          spanEnd: issue.spanEnd,
          quote: issue.quote,
          evidence: issue.suggestion === null ? issue.evidence : { ...issue.evidence, right: issue.suggestion },
          detectorVersion: PROOFREAD_DETECTOR,
          issueKey: sha256Hex(
            `${chapterId}|${version.id}|${PROOFREAD_DETECTOR}|${issue.kind}|${String(issue.spanStart)}|${String(issue.spanEnd)}`,
          ).slice(0, 32),
        }))
        .filter((input) => !ignored.has(input.issueKey));
      const inserted = inputs.length === 0 ? 0 : await store.saveStyleFindings(inputs);
      const rows = await store.listStyleFindings({
        workId,
        chapterId,
        status: 'open',
        detectorVersion: PROOFREAD_DETECTOR,
        limit: 100,
      });
      return {
        detectorVersion: PROOFREAD_DETECTOR,
        scannedChars: version.body.replace(/\s+/gu, '').length,
        petPhrases,
        inserted,
        items: rows.map(serializeFinding),
      };
    },

    async previewReplacements(chapterId, input) {
      const store = requireStore();
      const detail = await store.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const version = detail.currentVersion;
      if (version === null) throw new ApiError(409, 'E_STATE_CONFLICT', '本章还没有正文');
      const query = String(input?.query ?? '');
      if (query.trim() === '') throw validationError('query 不能为空');
      if (query.length > 200) throw validationError('query 最多 200 字');
      const limit = Math.min(Math.max(Number(input?.limit ?? 200), 1), 500);
      const found = findReplacementMatches(version.body, query, limit + 1);
      return {
        query,
        items: found.slice(0, limit),
        total: Math.min(found.length, limit),
        truncated: found.length > limit,
      };
    },

    async applyReplacements(chapterId, input) {
      const store = requireStore();
      const detail = await store.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const version = detail.currentVersion;
      if (version === null) throw new ApiError(409, 'E_STATE_CONFLICT', '本章还没有正文');

      const query = String(input?.query ?? '');
      if (query.trim() === '') throw validationError('query 不能为空');
      const replacement = String(input?.replacement ?? '');
      const rawSpans = Array.isArray(input?.spans) ? input.spans : [];
      if (rawSpans.length === 0) throw validationError('spans 不能为空');

      const body = version.body;
      const spans = rawSpans
        .map((item) => {
          const record = item as Record<string, unknown>;
          const start = Number(record.start);
          const end = Number(record.end);
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > body.length) {
            throw validationError('spans 必须是合法的 [start,end) 区间');
          }
          return { start, end };
        })
        .sort((a, b) => a.start - b.start);

      let cursor = 0;
      let newBody = '';
      for (const span of spans) {
        if (span.start < cursor) throw validationError('spans 不能重叠');
        // 逐处校验原文：正文被别的入口改过就拒绝，避免按旧坐标改错地方
        if (body.slice(span.start, span.end) !== query) {
          throw new ApiError(409, 'E_STALE_SELECTION', '正文已变化，请重新预览后再替换');
        }
        newBody += `${body.slice(cursor, span.start)}${replacement}`;
        cursor = span.end;
      }
      newBody += body.slice(cursor);

      if (newBody === body) return { replaced: 0, version: null, chapter: detail.chapter };
      // 走版本机制：产生新版本，绝不 UPDATE 正文（FR-09 底线）
      const saved = await store.saveVersion({
        chapterId,
        body: newBody,
        origin: 'human',
        parentVersionId: version.id,
      });
      return { replaced: spans.length, version: saved.version, chapter: saved.chapter };
    },

    async getEntityImpact(workId, input) {
      const raw = Array.isArray(input?.entities) ? (input.entities as unknown[]) : [];
      const entities = raw
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : '',
          name: typeof item.name === 'string' ? item.name.trim() : '',
        }))
        .filter((item) => item.id !== '' && item.name !== '')
        .slice(0, 100);
      if (entities.length === 0) throw validationError('entities 至少给一个 {id,name}');
      const records = await requireStore().findEntityMentions({ workId, entities });
      return {
        items: records.map((record) => ({
          id: record.id,
          chapters: record.chapters.map((chapter) => ({
            chapterNo: chapter.chapterNo,
            title: chapter.title,
            sources: chapter.sources,
          })),
        })),
      };
    },

    async markEntityImpactStale(workId, input) {
      const raw = Array.isArray(input?.entities) ? (input.entities as unknown[]) : [];
      const entities = raw
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : '',
          name: typeof item.name === 'string' ? item.name.trim() : '',
        }))
        .filter((item) => item.id !== '' && item.name !== '')
        .slice(0, 100);
      if (entities.length === 0) throw validationError('entities 至少给一个 {id,name}');
      const records = await requireStore().findEntityMentions({ workId, entities });
      const chapterIds = records.flatMap((record) =>
        record.chapters
          .filter((chapter) => chapter.chapterId !== null)
          .map((chapter) => chapter.chapterId as string),
      );
      // 原因一律码值（迁移 0051 起有 CHECK）；「哪几个设定变了」调用方本来就知道，
      // 原来这里把中文整句写进库里，界面按原因决定要不要给重写入口时就永远匹配不上。
      const marked = await requireStore().markChaptersStaleByIds(workId, chapterIds, 'setting_changed');
      return { marked };
    },

    async getManuscript(workId, input) {
      const limit = Math.min(Math.max(input?.limit ?? 20, 1), 200);
      const items = await requireStore().listManuscript({
        workId,
        ...(input?.fromChapterNo === undefined ? {} : { fromChapterNo: input.fromChapterNo }),
        limit,
      });
      const last = items[items.length - 1];
      return {
        items,
        // 少于要求条数 = 已经到底
        nextFromChapterNo: items.length < limit || last === undefined ? null : last.chapterNo + 1,
      };
    },

    async continueScene(chapterId, input) {
      const store = requireStore();
      const detail = await store.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const current = detail.currentVersion;
      if (current === null || current.body.trim() === '') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '本章还没有正文，先写一点再续写');
      }

      const gatewayFactory = options.continuationGatewayFactory ?? options.gatewayFactory;
      const gateway = gatewayFactory === undefined ? null : await gatewayFactory();
      if (gateway === null) {
        throw new ApiError(503, 'E_KEY_MISSING', '未配置写作模型（chapter_write 任务路由），无法续写', {
          actionUrl: '/settings/models',
        });
      }

      const tail = String(input?.tail ?? '').trim() || current.body.slice(-1200);
      if (tail.length < 20) throw validationError('结尾片段至少 20 字（或让本章正文更长一些）');
      const wordTarget = Math.min(Math.max(Number(input?.wordTarget ?? 800), 100), 3000);
      const summary = String(input?.summary ?? '').trim() || '（作者未填，按上文推断）';
      const sceneChange = String(input?.sceneChange ?? '').trim() || '（作者未填，按上文推断）';
      const nextBeat = String(input?.nextBeat ?? '').trim() || '（作者未填，按上文推断）';

      // 模板走版本库（work > global），缺失回落内置 v2
      const fallback = L4_CONTINUATION_TEMPLATE_V2;
      const template = await (async (): Promise<string> => {
        try {
          const { items } = await requirePrompt().listTemplates(detail.chapter.workId);
          const candidates = items.filter((item) => item.key === 'L4.continuation');
          const chosen = candidates.find((item) => item.scope === 'work') ?? candidates.find((item) => item.scope === 'global');
          const content = chosen?.currentVersion?.content;
          return typeof content === 'string' && content.trim() !== '' ? content : fallback;
        } catch {
          return fallback;
        }
      })();

      const content = renderTemplate(
        template,
        { summary, sceneChange, nextBeat, tail: tail.slice(-4000), wordTarget },
        { strict: false },
      );
      const startedAt = Date.now();
      const result = await gateway.streamChat({
        messages: [
          { role: 'system', content },
          { role: 'user', content: `请从下面这段之后继续写，目标约 ${String(wordTarget)} 字：\n${tail.slice(-1200)}` },
        ],
        temperature: 0.8,
      });
      const text = result.text.trim();
      if (text === '') {
        throw new ApiError(502, 'E_CONTINUATION_EMPTY', '模型没有给出续写内容，请重试');
      }
      return {
        text,
        wordTarget,
        durationMs: Date.now() - startedAt,
        // 与局部建议同口径：不入版本、不建 generation（因此也不计费）
        versionId: null,
      };
    },

    // ── 提示词版本库（S2-AI-02） ──────────────────────────────────────
    async listPrompts(workId) {
      const prompts = requirePrompt();
      const { items } = await prompts.listTemplates(workId);
      const serialize = (version: PromptVersionRecord): Record<string, unknown> => ({
        id: version.id,
        templateId: version.templateId,
        versionNo: version.versionNo,
        content: version.content,
        contentHash: version.contentHash,
        params: version.params,
        createdBy: version.createdBy,
        createdAt: version.createdAt.toISOString(),
      });
      const result = [];
      for (const item of items) {
        const versions = await prompts.listVersions(item.id);
        result.push({
          id: item.id,
          layer: item.layer,
          key: item.key,
          name: item.name,
          scope: item.scope,
          workId: item.workId,
          status: item.status,
          currentVersionId: item.currentVersionId,
          currentVersion: item.currentVersion === null ? null : serialize(item.currentVersion),
          versions: versions.map(serialize),
        });
      }
      return { items: result };
    },

    async createPromptVersion(templateId, input) {
      const content = typeof input.content === 'string' ? input.content : '';
      if (content.trim() === '') throw validationError('content 不能为空');
      const prompts = requirePrompt();
      const template = await prompts.getTemplate(templateId);
      if (template === null) throw notFoundError(`模板 ${templateId} 不存在`);
      const version = await prompts.createVersion({
        templateId,
        content,
        params:
          typeof input.params === 'object' && input.params !== null && !Array.isArray(input.params)
            ? (input.params as Record<string, unknown>)
            : null,
        createdBy: 'user',
        ...(input.activate === false ? { activate: false } : {}),
      });
      return {
        templateId,
        version: {
          id: version.id,
          versionNo: version.versionNo,
          contentHash: version.contentHash,
          createdAt: version.createdAt.toISOString(),
        },
      };
    },

    async rollbackPrompt(templateId, versionId) {
      if (versionId === '') throw validationError('versionId 必传');
      const template = await requirePrompt().setCurrentVersion(templateId, versionId);
      return {
        id: template.id,
        key: template.key,
        layer: template.layer,
        currentVersionId: template.currentVersionId,
      };
    },

    async listCalibrations(modelId) {
      const items = await requirePrompt().listCalibrations(modelId);
      return { items: items.map((item) => ({ ...item, updatedAt: item.updatedAt.toISOString() })) };
    },

    async putCalibration(modelId, layer, input) {
      if (!/^L[1-7]$/u.test(layer)) throw validationError('layer 必须是 L1–L7');
      const temperature =
        input.temperature === undefined || input.temperature === null ? null : Number(input.temperature);
      if (temperature !== null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
        throw validationError('temperature 必须在 0–2');
      }
      const topP = input.topP === undefined || input.topP === null ? null : Number(input.topP);
      if (topP !== null && (!Number.isFinite(topP) || topP < 0 || topP > 1)) {
        throw validationError('topP 必须在 0–1');
      }
      const record = await requirePrompt().upsertCalibration({
        modelId,
        layer: layer as PromptLayerCode,
        ...(typeof input.versionId === 'string' ? { versionId: input.versionId } : {}),
        temperature,
        topP,
        ...(typeof input.negativeListVersion === 'string'
          ? { negativeListVersion: input.negativeListVersion }
          : {}),
        ...(input.score === undefined || input.score === null ? {} : { score: Number(input.score) }),
      });
      return { ...record, updatedAt: record.updatedAt.toISOString() };
    },

    async startAbTest(chapterId, input) {
      const versionA =
        typeof input.versionA === 'string' ? input.versionA : typeof input.version_a === 'string' ? input.version_a : '';
      const versionB =
        typeof input.versionB === 'string' ? input.versionB : typeof input.version_b === 'string' ? input.version_b : '';
      if (versionA === '' || versionB === '') throw validationError('versionA 与 versionB 必传');
      if (versionA === versionB) throw validationError('A/B 两个版本必须不同');
      const chapter = await requireStore().getChapter(chapterId);
      if (chapter === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const prompts = requirePrompt();
      const [a, b] = await Promise.all([prompts.getVersion(versionA), prompts.getVersion(versionB)]);
      if (a === null || b === null) throw notFoundError('提示词版本不存在');
      const abTest = await prompts.createAbTest({ chapterId, versionA, versionB });
      const repos = requireRepos();
      const task = await repos.tasks.create({
        workId: chapter.workId,
        type: 'prompt_ab',
        totalUnits: 2,
        payload: { abTestId: abTest.id },
      });
      await repos.tasks.addStep({ taskId: task.id, unitKey: 'a' });
      await repos.tasks.addStep({ taskId: task.id, unitKey: 'b' });
      track(runAbJob({ taskId: task.id, abTestId: abTest.id, chapterId, versionA, versionB }), task.id);
      return { abTestId: abTest.id, taskId: task.id };
    },

    async getAbTest(id) {
      const ab = await requirePrompt().getAbTest(id);
      if (ab === null) throw notFoundError(`A/B 记录 ${id} 不存在`);
      const prompts = requirePrompt();
      const describe = async (generationId: string | null): Promise<Record<string, unknown> | null> => {
        if (generationId === null) return null;
        const generation = await requireStore().getGeneration(generationId).catch(() => null);
        if (generation === null) return null;
        const version =
          generation.version === null ? null : await requireStore().getVersion(generation.version.id);
        return {
          generationId,
          status: generation.status,
          versionId: generation.version?.id ?? null,
          versionNo: generation.version?.versionNo ?? null,
          body: version?.body ?? null,
          costMicro: generation.usage.costMicro,
        };
      };
      const promptOf = async (versionId: string | null): Promise<Record<string, unknown> | null> => {
        if (versionId === null) return null;
        const version = await prompts.getVersion(versionId);
        return version === null
          ? null
          : { id: version.id, versionNo: version.versionNo, content: version.content };
      };
      return {
        abTest: {
          id: ab.id,
          chapterId: ab.chapterId,
          versionA: ab.versionA,
          versionB: ab.versionB,
          resultAGenerationId: ab.resultAGenerationId,
          resultBGenerationId: ab.resultBGenerationId,
          chosen: ab.chosen,
          reason: ab.reason,
          createdAt: ab.createdAt.toISOString(),
        },
        a: await describe(ab.resultAGenerationId),
        b: await describe(ab.resultBGenerationId),
        promptA: await promptOf(ab.versionA),
        promptB: await promptOf(ab.versionB),
      };
    },

    async chooseAbTest(id, input) {
      const chosen = input.chosen === 'b' ? 'b' : input.chosen === 'a' ? 'a' : null;
      if (chosen === null) throw validationError('chosen 必须是 a 或 b');
      const ab = await requirePrompt().getAbTest(id);
      if (ab === null) throw notFoundError(`A/B 记录 ${id} 不存在`);
      const generationId = chosen === 'a' ? ab.resultAGenerationId : ab.resultBGenerationId;
      if (generationId === null) throw new ApiError(409, 'E_STATE_CONFLICT', '该版本还没有完成生成');
      const generation = await requireStore().getGeneration(generationId);
      if (generation === null || generation.version === null) {
        throw new ApiError(409, 'E_STATE_CONFLICT', '该版本没有可采纳的正文');
      }
      const adopt = input.adopt !== false;
      const chapter = adopt ? await requireStore().adopt(ab.chapterId, generation.version.id) : null;
      const updated = await requirePrompt().chooseAb(id, {
        chosen: chosen === 'b',
        reason:
          typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null,
      });
      return {
        abTest: {
          id: updated.id,
          chosen: updated.chosen,
          reason: updated.reason,
          versionA: updated.versionA,
          versionB: updated.versionB,
        },
        adoptedVersionId: chapter?.currentVersionId ?? null,
      };
    },

    async getPipeline(workId) {
      return requirePipeline().getPipeline(workId) as unknown as Record<string, unknown>;
    },

    async putPipeline(workId, input) {
      return requirePipeline().putPipeline(workId, input) as unknown as Record<string, unknown>;
    },

    async getMemoryFile(workId) {
      return requirePipeline().getMemoryFile(workId) as unknown as Record<string, unknown>;
    },

    async refreshMemoryFile(workId) {
      return requirePipeline().refreshMemoryFile(workId) as unknown as Record<string, unknown>;
    },

    async deleteMemoryFile(workId) {
      return requirePipeline().deleteMemoryFile(workId) as unknown as Record<string, unknown>;
    },

    async cleanupWorkMemory(workId) {
      await requirePipeline().cleanupWorkMemory(workId);
    },

    async startAudit(workId, input) {
      return requirePipeline().startAudit(workId, input) as unknown as Record<string, unknown>;
    },

    async getAudit(workId, auditId) {
      return requirePipeline().getAudit(workId, auditId) as unknown as Record<string, unknown>;
    },

    async runAudit(workId, input) {
      const chapterNo = Number(input.chapterNo ?? 0);
      if (!Number.isInteger(chapterNo) || chapterNo < 1) {
        throw validationError('chapterNo 必传且必须是正整数');
      }
      const outcome = await requirePipeline().runAudit({
        workId,
        ...(typeof input.chapterId === 'string' ? { chapterId: input.chapterId } : {}),
        chapterNo,
        ...(typeof input.versionId === 'string' ? { versionId: input.versionId } : {}),
        wordCount: Number(input.wordCount ?? 0),
        force: input.force === true,
      });
      return {
        ...outcome,
        costMicro: outcome.costMicro.toString(),
      };
    },

    async listConsistencyIssues(workId, input) {
      const items = await requirePipeline().listIssues(workId, {
        ...(typeof input.detector === 'string' ? { detector: input.detector } : {}),
        ...(typeof input.status === 'string' ? { status: input.status } : {}),
        limit: Number(input.limit ?? 50),
      });
      return {
        items: items.map((issue) => ({
          id: issue.id,
          chapterId: issue.chapterId,
          versionId: issue.versionId,
          dimension: issue.dimension,
          severity: issue.severity,
          quote: issue.quote,
          evidence: issue.evidence,
          status: issue.status,
          detector: issue.detector,
          detectorVersion: issue.detectorVersion,
          createdAt: issue.createdAt.toISOString(),
        })),
      };
    },

    async reviseChapterStyle(chapterId, input) {
      const store = requireStore();
      const detail = await store.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const sourceVersion = detail.currentVersion;
      if (sourceVersion === null || sourceVersion.body.trim() === '') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '本章还没有正文，无法修订');
      }
      const gateway =
        options.reviserGatewayFactory === undefined ? null : await options.reviserGatewayFactory();
      if (gateway === null) {
        throw new ApiError(503, 'E_KEY_MISSING', '未配置修订模型（revise 任务路由），无法执行文风修订', {
          actionUrl: '/settings/models',
        });
      }

      const mode = input?.mode === 'imitation' ? 'imitation' : 'auto';
      const workId = detail.chapter.workId;
      const bible = await requireAuthoring().getLatestBible(workId).catch(() => null);
      const characterNames = bible === null ? [] : bible.characters.map((item) => item.name);

      // 负面清单：优先入参；否则从当前 L5 模板的引号短语解析。
      let negativePhrases: string[] = [];
      if (Array.isArray(input?.negativePhrases)) {
        negativePhrases = (input?.negativePhrases as unknown[]).filter(
          (item): item is string => typeof item === 'string' && item.trim() !== '',
        );
      } else {
        const layers = await requirePrompt()
          .resolveLayers(workId)
          .catch(() => ({}) as Record<string, never>);
        const content = layers.L5?.content ?? '';
        negativePhrases = [...content.matchAll(/[“"]([^”"]{2,16})[”"]/gu)].map((match) => match[1] as string);
      }
      const styleHints =
        Array.isArray(input?.styleHints)
          ? (input?.styleHints as unknown[]).filter((item): item is string => typeof item === 'string')
          : [];
      const imitationSample =
        mode === 'imitation'
          ? typeof input?.styleSample === 'string' && input.styleSample.trim() !== ''
            ? input.styleSample
            : null
          : null;

      const repos = requireRepos();
      const generation = await repos.generations.create({
        workId,
        chapterId,
        kind: 'revise',
        role: 'writer',
        mode: 'byok',
      });
      await store.markGenerationRunning(generation.id);
      const revision = await store.createStyleRevision({
        chapterId,
        sourceVersionId: sourceVersion.id,
        generationId: generation.id,
      });

      const startedAt = Date.now();
      const outcome = await runStyleRevision({
        gateway,
        text: sourceVersion.body,
        negativePhrases,
        styleHints,
        imitationSample,
        characterNames,
      });

      // 单独计量（kind=revise 的生成 + usage_ledger 行）。
      await repos.usage
        .record({
          workId,
          chapterId,
          generationId: generation.id,
          role: 'writer',
          mode: 'byok',
          tokensIn: outcome.usage.tokensIn,
          tokensOut: outcome.usage.tokensOut,
          costMicro: 0n,
        })
        .catch(() => undefined);
      await store
        .updateGenerationUsage(generation.id, {
          durationMs: outcome.durationMs,
          ttftMs: null,
        })
        .catch(() => undefined);

      if (outcome.status === 'skipped') {
        await store.finishGeneration(generation.id, 'failed', 'E_REVISE_FAILED');
        await store
          .finishStyleRevision(revision.id, { accepted: false, rejectReason: 'revise_failed' })
          .catch(() => undefined);
        throw new ApiError(502, 'E_REVISE_FAILED', outcome.detail ?? '修订模型调用失败', {
          mode,
        });
      }

      if (outcome.status === 'rejected') {
        await store.finishGeneration(generation.id, 'failed', 'E_PLOT_CHANGED');
        await store.finishStyleRevision(revision.id, {
          accepted: false,
          rejectReason: 'plot_changed',
          diff: (outcome.invariant?.changed ?? {}) as unknown as Record<string, unknown>,
        });
        await repos.events
          .record({
            name: 'style_revision_rejected',
            workId,
            chapterId,
            props: {
              plot_changed: true,
              mode,
              changed: outcome.invariant?.changed ?? null,
            },
          })
          .catch(() => undefined);
        throw new ApiError(422, 'E_PLOT_CHANGED', '修订改变了剧情（人物/事件/数字集合），已拒绝', {
          mode,
          revisionId: revision.id,
          generationId: generation.id,
          changed: outcome.invariant?.changed ?? null,
          invariantVersion: outcome.invariant?.version,
        });
      }

      const revisedText = outcome.revisedText ?? '';
      const pending = await store.savePendingVersion({
        chapterId,
        body: revisedText,
        origin: 'ai',
        parentVersionId: sourceVersion.id,
        generationId: generation.id,
      });
      await store.finishGeneration(generation.id, 'completed');
      const finished = await store.finishStyleRevision(revision.id, {
        resultVersionId: pending.id,
        diff: (outcome.diff ?? null) as unknown as Record<string, unknown> | null,
        accepted: null,
      });

      const before = computeStyleMetrics(sourceVersion.body, { negativePhrases });
      const after = computeStyleMetrics(revisedText, { negativePhrases });
      return {
        mode,
        generationId: generation.id,
        revisionId: finished.id,
        pendingVersionId: pending.id,
        pendingVersionNo: pending.versionNo,
        diff: outcome.diff ?? null,
        style: {
          before: before.metrics,
          after: after.metrics,
          negativeHitsBefore: before.metrics.negativeHits,
          negativeHitsAfter: after.metrics.negativeHits,
        },
        invariant: {
          ok: outcome.invariant?.ok ?? true,
          version: outcome.invariant?.version ?? 'plot-invariant-v1',
          changed: outcome.invariant?.changed ?? {},
        },
        durationMs: outcome.durationMs || Date.now() - startedAt,
        note: '修订稿为「待合并」：请在逐段 diff 中确认后再合并；不会自动覆盖正文。',
      };
    },

    async listStyleRevisions(chapterId) {
      const items = await requireStore().listStyleRevisions(chapterId, 20);
      return {
        items: items.map((item) => ({
          id: item.id,
          sourceVersionId: item.sourceVersionId,
          resultVersionId: item.resultVersionId,
          accepted: item.accepted,
          rejectReason: item.rejectReason,
          generationId: item.generationId,
          diff: item.diff,
          createdAt: item.createdAt.toISOString(),
        })),
      };
    },

    async runAiStyleCheck(chapterId) {
      const st = requireStore();
      const detail = await st.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const body = detail.currentVersion?.body ?? '';
      if (body.trim() === '') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '本章还没有正文，无法计算文风风险');
      }
      const calibration = aiStyleCalibrationProvider();
      // PRD §10.2 的 `style_risk_computed` 是「完成/跳过」两态事件；跳过同样要落一行，
      // 否则 SSE warning 一旦划过就无从回答「哪些章没算成」。
      const recordSkipped = async (reason: string): Promise<void> => {
        if (repos === null) return;
        await repos.events
          .record({
            name: 'style_risk_computed',
            workId: detail.chapter.workId,
            chapterId,
            props: {
              score: null,
              band: null,
              confidence: null,
              detectorVersion: AI_STYLE_VERSION,
              status: 'skipped',
              reason,
            },
          })
          .catch(() => undefined);
      };
      if (calibration === null) {
        // 不出风险分，但别让作者什么也看不到：给一份不依赖人类语料基线的
        // 确定性读数（短句占比 / 连续同长句 / 套语命中），只提示、不拦截、不改状态。
        // 这正好能验证 L2/L5 的句长节奏改动有没有起效。
        const quickSignals = quickStyleSignals(body);
        logger.warn('AI 文风风险跳过：缺少校准文件，改给免校准的确定性读数', { chapterId });
        await recordSkipped('calibration_missing');
        return {
          status: 'skipped',
          reason: 'calibration_missing',
          chapterId,
          versionId: detail.currentVersion?.id ?? null,
          detectorVersion: AI_STYLE_VERSION,
          quickSignals,
          note: '缺少人类语料校准（calibration-v1.json），本次不出风险分；以下为确定性的句长与套语读数。',
        };
      }
      try {
        const negativePhrases = await styleNegativePhrases(detail.chapter.workId, undefined);
        const report = computeAiStyleReport(body, calibration, { negativePhrases });
        const metrics = computeStyleMetrics(body, { negativePhrases });
        const saved = await st.saveStyleReport({
          chapterId,
          versionId: detail.currentVersion?.id ?? null,
          metricsJson: { ...metrics.metrics, aiStyle: report },
          hitsJson: { hits: metrics.hits },
          detectorVersion: AI_STYLE_VERSION,
        });
        // S3-AI-03：证据落为审查项（#63 的数据源）。low 不产条目（无可审内容）；
        // 已忽略的同键不再写回；写失败只丢审查项，不影响风险报告本身。
        const versionId = detail.currentVersion?.id ?? null;
        let findingCount: number | null = 0;
        if (report.band !== 'low') {
          const ignored = await st
            .listIgnoredStyleIssueKeys(detail.chapter.workId, AI_STYLE_VERSION)
            .catch(() => [] as readonly string[]);
          const inputs = report.evidence
            .map((item) => ({
              workId: detail.chapter.workId,
              chapterId,
              versionId,
              kind: item.kind,
              severity: report.band === 'high' || report.band === 'very_high' ? 'warn' as const : 'hint' as const,
              spanStart: item.span[0],
              spanEnd: item.span[1],
              quote: item.quote,
              evidence: { label: item.label, suggestion: item.suggestion },
              metric: { ...item.metric },
              score: report.score,
              band: report.band,
              confidence: report.confidence,
              detectorVersion: AI_STYLE_VERSION,
              issueKey: styleIssueKeyOf({ chapterId, versionId, kind: item.kind, span: item.span }),
            }))
            .filter((item) => !ignored.includes(item.issueKey));
          // 审查项写失败不影响风险报告本身，但必须留痕：null 表示「没写成」，
          // 不能写成 0——那会被读成「本章没有问题」。
          findingCount = inputs.length === 0 ? 0 : await st
            .saveStyleFindings(inputs)
            .catch((error: unknown) => {
              logger.warn('文风风险审查项写入失败（风险报告仍已落库）', {
                chapterId,
                err: error instanceof Error ? error.message : String(error),
              });
              return null;
            });
        }
        if (repos !== null) {
          await repos.events
            .record({
              name: 'style_risk_computed',
              workId: detail.chapter.workId,
              chapterId,
              props: {
                score: report.score,
                band: report.band,
                confidence: report.confidence,
                detectorVersion: AI_STYLE_VERSION,
                status: 'completed',
                findings: findingCount,
              },
            })
            .catch(() => undefined);
        }
        return {
          status: 'completed',
          chapterId,
          versionId: saved.versionId,
          detectorVersion: AI_STYLE_VERSION,
          findings: findingCount,
          report,
        };
      } catch (error) {
        logger.warn('AI 文风风险计算失败，章节状态保持不变', { chapterId, err: errorMessageOf(error) });
        await recordSkipped('compute_failed');
        return {
          status: 'skipped',
          reason: 'compute_failed',
          chapterId,
          versionId: detail.currentVersion?.id ?? null,
          detectorVersion: AI_STYLE_VERSION,
        };
      }
    },

    async getAiStyleReport(chapterId) {
      const st = requireStore();
      const detail = await st.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const saved = await st.getLatestStyleReport(chapterId, {
        versionId: detail.currentVersion?.id ?? null,
        detectorVersion: AI_STYLE_VERSION,
      });
      if (saved === null) return { status: 'not_computed', chapterId, report: null };
      return {
        status: 'completed',
        chapterId,
        versionId: saved.versionId,
        report: saved.metricsJson.aiStyle ?? null,
      };
    },

    async listStyleFindings(workId, input) {
      const st = requireStore();
      const rawStatus = input.status === undefined || input.status === null || input.status === ''
        ? null
        : String(input.status);
      if (rawStatus !== null && !['open', 'ignored', 'resolved'].includes(rawStatus)) {
        throw validationError('status 只能是 open / ignored / resolved');
      }
      const status: 'open' | 'ignored' | 'resolved' | null =
        rawStatus === 'open' || rawStatus === 'ignored' || rawStatus === 'resolved' ? rawStatus : null;
      const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(200, input.limit)) : 100;
      const items = await st.listStyleFindings({
        workId,
        ...(typeof input.chapterId === 'string' && input.chapterId !== '' ? { chapterId: input.chapterId } : {}),
        status,
        detectorVersion: AI_STYLE_VERSION,
        limit,
      });
      return {
        items: items.map((item) => ({
          id: item.id,
          chapterId: item.chapterId,
          versionId: item.versionId,
          kind: item.kind,
          severity: item.severity,
          span: [item.spanStart, item.spanEnd],
          quote: item.quote,
          evidence: item.evidence,
          metric: item.metric,
          score: item.score,
          band: item.band,
          confidence: item.confidence,
          status: item.status,
          ignoreReason: item.ignoreReason ?? null,
          feedbackLabel: item.feedbackLabel ?? null,
          detectorVersion: item.detectorVersion,
          issueKey: item.issueKey,
          createdAt: item.createdAt.toISOString(),
        })),
      };
    },

    async getStyleFindingTrend(workId) {
      const st = requireStore();
      const [rows, calibration] = await Promise.all([
        st.getStyleFindingTrend(workId, AI_STYLE_VERSION),
        st.getStyleFindingCalibration(workId, AI_STYLE_VERSION),
      ]);
      return {
        detectorVersion: AI_STYLE_VERSION,
        // 趋势只列「有检测记录」的章；未算过的章不补零，避免把「没测」读成「低风险」。
        items: rows.map((row) => ({
          chapterNo: row.chapterNo,
          chapterId: row.chapterId,
          versionId: row.versionId,
          score: row.score,
          band: row.band,
          confidence: row.confidence,
          findings: row.findings,
          openFindings: row.openFindings,
          detectedAt: row.detectedAt === null ? null : row.detectedAt.toISOString(),
        })),
        calibration,
      };
    },

    /** #63 反馈：状态（忽略/撤销/已解决）与人工判定（tp/fp/unsure）可在一次调用里写。 */
    async updateStyleFinding(id, input) {
      const st = requireStore();
      const status = input.status === undefined || input.status === null ? null : String(input.status);
      const label = input.label === undefined || input.label === null ? null : String(input.label);
      if (status === null && label === null) {
        throw validationError('至少提供 status（ignored/resolved/open）或 label（tp/fp/unsure）');
      }
      if (status !== null && !['ignored', 'resolved', 'open'].includes(status)) {
        throw validationError('status 只能是 ignored / resolved / open');
      }
      if (label !== null && !['tp', 'fp', 'unsure'].includes(label)) {
        throw validationError('label 只能是 tp / fp / unsure');
      }
      const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (status === 'ignored' && reason === '') {
        throw validationError('忽略审查项必须填写 reason（区分「不采纳」与「确实是误报」）');
      }
      let record = null;
      if (status === 'ignored') record = await st.ignoreStyleFinding(id, reason);
      else if (status === 'resolved') record = await st.resolveStyleFinding(id);
      else if (status === 'open') record = await st.reopenStyleFinding(id);
      if (label !== null) {
        record = await st.setStyleFindingFeedback(id, label as 'tp' | 'fp' | 'unsure');
      }
      if (record === null) throw notFoundError(`审查项 ${id} 不存在`);
      return {
        id: record.id,
        status: record.status,
        ignoreReason: record.ignoreReason ?? null,
        feedbackLabel: record.feedbackLabel ?? null,
        issueKey: record.issueKey,
      };
    },

    async runConsistencyCheck(chapterId) {
      const store = requireStore();
      const detail = await store.getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const body = detail.currentVersion?.body ?? '';
      if (body.trim() === '') {
        throw new ApiError(409, 'E_STATE_CONFLICT', '本章还没有正文，无法做语义校验');
      }
      const outcome = await runLlmLayer({
        workId: detail.chapter.workId,
        chapterId,
        chapterNo: detail.chapter.chapterNo,
        versionId: detail.currentVersion?.id ?? null,
        chapterText: body,
      });
      return {
        status: outcome.status,
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        detected: outcome.detected,
        created: outcome.created,
        skippedIgnored: outcome.skippedIgnored,
        issues: outcome.issues,
      };
    },

    async ignoreConsistencyIssue(id, input) {
      const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (reason === '') {
        throw validationError('忽略问题必须填写 reason（学会区分「不采纳」与「确实是误报」）');
      }
      const issue = await requireStore().ignoreConsistencyIssue(id, reason);
      return {
        id: issue.id,
        status: issue.status,
        ignoreReason: issue.ignoreReason ?? null,
        ignoredAt: issue.ignoredAt === null || issue.ignoredAt === undefined ? null : issue.ignoredAt.toISOString(),
      };
    },

    async reopenConsistencyIssue(id) {
      const issue = await requireStore().reopenConsistencyIssue(id);
      return { id: issue.id, status: issue.status, ignoreReason: null, ignoredAt: null };
    },

    async importConsistencyCalibration(workId, input) {
      const raw = input.items;
      if (!Array.isArray(raw) || raw.length === 0) {
        throw validationError('items 必须是非空数组');
      }
      const items = raw.map((item, index) => {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          throw validationError(`items[${String(index)}] 必须是对象`);
        }
        const row = item as Record<string, unknown>;
        const issueId = typeof row.issueId === 'string' ? row.issueId : '';
        const verdict: 'true_positive' | 'false_positive' | null =
          row.verdict === 'true_positive' || row.verdict === 'false_positive' ? row.verdict : null;
        if (issueId === '') throw validationError(`items[${String(index)}].issueId 必传`);
        if (verdict === null) {
          throw validationError(`items[${String(index)}].verdict 必须是 true_positive / false_positive`);
        }
        return {
          issueId,
          verdict,
          ...(typeof row.note === 'string' && row.note.trim() !== '' ? { note: row.note.trim() } : {}),
        };
      });
      const work = await requireAuthoring().getWork(workId);
      if (work === null) throw notFoundError(`作品 ${workId} 不存在`);
      const updated = await requireStore().applyConsistencyCalibration(workId, items);
      return { updated, total: items.length };
    },

    startGeneration,

    async startBatchGeneration(workId, input) {
      return startBatchGeneration(workId, input);
    },

    async regenerate(chapterId) {
      return startGeneration(chapterId, {});
    },

    async getGeneration(id) {
      const generation = await requireStore().getGeneration(id);
      if (generation === null) throw notFoundError(`生成记录 ${id} 不存在`);
      return generation;
    },

    async getChapterContext(chapterId) {
      const detail = await requireStore().getChapterDetail(chapterId);
      if (detail === null) throw notFoundError(`章节 ${chapterId} 不存在`);
      const generation = await requireStore().latestChapterGeneration(chapterId);
      if (generation === null) return { generation: null, manifest: null };
      return {
        generation: {
          id: generation.id,
          status: generation.status,
          createdAt: generation.createdAt.toISOString(),
          promptBundleHash: generation.promptBundleHash,
          cachePrefixHash: generation.cachePrefixHash,
          constraintBundleHash: generation.constraintBundleHash,
          tokensIn: generation.tokensIn,
          tokensOut: generation.tokensOut,
          costMicro: generation.costMicro,
        },
        manifest: generation.contextManifest,
      };
    },

    async listTasks(input) {
      const result = await requireStore().listTasks(input);
      const items = await Promise.all(result.items.map((item) => taskViewOf(item)));
      return { items, nextCursor: result.nextCursor };
    },

    async getTask(id) {
      const detail = await requireStore().getTaskDetail(id);
      if (detail === null) throw notFoundError(`任务 ${id} 不存在`);
      return { task: await taskViewOf(detail.task), steps: detail.steps };
    },

    async controlTask(id, action, input) {
      if (!['pause', 'resume', 'cancel', 'retry', 'rollback'].includes(action)) {
        throw validationError('action 必须是 pause/resume/cancel/retry/rollback');
      }
      if (action === 'rollback') {
        const raw = input?.toChapterNo ?? input?.to_chapter_no;
        const toChapterNo = Number(raw);
        if (!Number.isInteger(toChapterNo) || toChapterNo < 1) {
          throw validationError('rollback 需要 toChapterNo（正整数）');
        }
        const result = await requireStore().controlTask(id, 'rollback', {
          toChapterNo,
          ...(typeof input?.reason === 'string' && input.reason.trim() !== ''
            ? { reason: input.reason.trim() }
            : {}),
        });
        return {
          task: result.task,
          staleChapters: result.staleChapters ?? [],
          staleCount: result.staleChapters?.length ?? 0,
        };
      }
      // 批量任务点「继续」：状态改 running 不会被任何执行体接手（60 秒后对账按 E_QUEUE_LOST
      // 重新暂停，作者看到「继续后又自动暂停」）。改成**重新发起剩余章**，返回新任务号。
      if (action === 'resume' || action === 'retry') {
        const detail = await requireStore().getTaskDetail(id).catch(() => null);
        if (
          detail !== null &&
          detail.task.type === 'chapter_write_batch' &&
          ['paused', 'failed'].includes(detail.task.status)
        ) {
          return (await resumeBatchTask(id)) as unknown as Record<string, unknown>;
        }
      }
      const result = await requireStore().controlTask(id, action);
      return result.task as unknown as Record<string, unknown>;
    },

    async drain() {
      while (jobs.size > 0) {
        await Promise.allSettled([...jobs]);
      }
      if (pipelineCache !== null) await pipelineCache.drain();
    },
  };
  return runtime;
}
