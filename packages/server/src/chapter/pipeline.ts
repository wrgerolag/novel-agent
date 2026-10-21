/**
 * 多模型流水线编排（S2-AI-06；PRD FR-22 / ADR-22）。
 *
 * 三角色：**记忆官**（file-id 读全书 → 交接约束包）→ **主笔**（流式写本章）
 * → **巡检官**（低频全书语义巡检，只报不改）。
 *
 * 铁律：**记忆官与巡检官的任何失败都不得让章节失败**，只降级为 warning 并让主笔
 * 用本地上下文继续；只有主笔失败才走既有的三级切换与任务失败路径。
 *
 * 本模块不碰 SSE 帧格式（由 runtime 决定怎么播），只负责「调谁、存什么、降级成什么」。
 */
'use strict';

import {
  auditInterval,
  constraintBundleTokens,
  computeCostMicro,
  estimateMemoryTokens,
  priceRuleFromRow,
  memoryInterval,
  normalizePipelineConfig,
  renderConstraintBundle,
  runFullbookAudit,
  runMemoryStage,
  shouldAudit,
  type ChatGateway,
  type ConstraintBundle,
  type MemoryDegradeReason,
  type MemoryFileAdapter,
  type MemoryFileRef,
  type PipelineConfig,
  type PipelineRole,
  type PriceRule,
} from '@novel/ai-engine';
import {
  createRepositories,
  type AuthoringStore,
  type ChapterStore,
  type KeyVault,
  type MemoryFileState,
  type PgPool,
  type RepositorySet,
} from '@novel/storage';

import { ApiError } from '../api/errors';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { resolveChatCandidates } from '../models/resolver';

export interface PipelineRuntimeOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly pool: PgPool | null;
  readonly store?: ChapterStore;
  readonly authoringStore?: AuthoringStore;
  readonly vault?: KeyVault;
  /** 测试注入：记忆官网关（返回 null = 未配置）。 */
  readonly memoryGatewayFactory?: () => ChatGateway | null;
  /** 测试注入：巡检官网关。 */
  readonly auditorGatewayFactory?: () => ChatGateway | null;
  /** 记忆文件适配器（厂商 file-id 上传/删除；未注入时记忆官无 file，只送本地摘要）。 */
  readonly fileAdapter?: MemoryFileAdapter;
}

export interface PipelineRoleView {
  readonly modelId: string | null;
  readonly modelName: string | null;
  readonly ready: boolean;
  readonly missingCapabilities: readonly string[];
}

export interface PipelineView {
  readonly config: {
    readonly roles: Readonly<Record<PipelineRole, string | null>>;
    readonly mode: PipelineConfig['mode'];
    readonly checkpointEvery: number;
    readonly auditEvery: number;
    readonly postAudit: boolean;
    readonly memoryCostCapMicro: string;
  };
  readonly roles: Readonly<Record<PipelineRole, PipelineRoleView>>;
  readonly warnings: readonly string[];
  readonly memoryInterval: number;
  readonly auditInterval: number;
}

export interface MemoryRunInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly chapterNo: number;
  readonly generationId?: string | null;
  readonly taskId?: string | null;
  readonly wordCount: number;
}

export interface MemoryRunOutcome {
  readonly enabled: boolean;
  readonly called: boolean;
  readonly degraded: boolean;
  readonly reason?: MemoryDegradeReason | 'not_configured';
  readonly detail?: string;
  readonly bundle: ConstraintBundle | null;
  readonly hash: string | null;
  /** 注入主笔的约束包文本（已渲染；未产出时为空串）。 */
  readonly rendered: string;
  readonly tokens: number;
  readonly trimmed: boolean;
  readonly modelName: string | null;
  readonly costMicro: bigint;
  readonly durationMs: number;
  readonly uploadAttempted: boolean;
  readonly jsonRetried: boolean;
  readonly interval: number;
}

export interface AuditRunInput {
  readonly workId: string;
  readonly chapterId?: string | null;
  readonly chapterNo: number;
  readonly versionId?: string | null;
  readonly wordCount: number;
  /** true = 忽略频率直接跑（手动触发）。 */
  readonly force?: boolean;
}

export interface AuditRunOutcome {
  readonly ran: boolean;
  readonly skippedReason?: 'not_configured' | 'interval_not_reached';
  readonly status: 'completed' | 'skipped';
  readonly issueCount: number;
  readonly summary: string | null;
  readonly modelName: string | null;
  readonly costMicro: bigint;
  readonly durationMs: number;
  readonly fromChapter: number;
  readonly toChapter: number;
}

const AUDIT_EVENT = 'fullbook_audit';
const PIPELINE_ROLE_ORDER: readonly PipelineRole[] = ['memory', 'writer', 'auditor'];

function roleLabel(role: PipelineRole): string {
  return role === 'memory' ? '记忆官' : role === 'writer' ? '主笔' : '巡检官';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bigintOr(value: unknown, fallback: bigint): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      return BigInt(value.trim());
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function costOf(price: PriceRule | null, tokensIn: number, tokensOut: number): bigint {
  if (price === null || (tokensIn === 0 && tokensOut === 0)) return 0n;
  return computeCostMicro({ tokensIn, tokensOut, rule: price });
}

/** 从拼接好的全书中切出 [from, to] 章（按 `=== 第 N 章 ===` 分隔）。 */
function sliceBook(
  text: string,
  from: number,
  to: number,
): readonly { chapterNo: number; text: string }[] {
  const marks = [...text.matchAll(/=== 第 (\d+) 章 ===/gu)];
  const picked: { chapterNo: number; text: string }[] = [];
  for (let index = 0; index < marks.length; index += 1) {
    const mark = marks[index]!;
    const no = Number(mark[1]);
    if (no < from || no > to) continue;
    const start = (mark.index ?? 0) + mark[0].length;
    const end = marks[index + 1]?.index ?? text.length;
    picked.push({ chapterNo: no, text: text.slice(start, end).trim() });
  }
  if (picked.length === 0 && text.trim() !== '') {
    return [{ chapterNo: to, text: text.slice(0, 40_000) }];
  }
  return picked;
}

export function createPipelineRuntime(options: PipelineRuntimeOptions) {
  const { config, logger } = options;
  const store = options.store ?? null;
  const authoring = options.authoringStore ?? null;
  let reposCache: RepositorySet | null = null;

  function requireStore(): ChapterStore {
    if (store === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：流水线不可用');
    return store;
  }
  function requireAuthoring(): AuthoringStore {
    if (authoring === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：流水线不可用');
    return authoring;
  }
  function requireRepos(): RepositorySet {
    if (reposCache !== null) return reposCache;
    if (options.pool === null) throw new ApiError(503, 'E_DB_UNAVAILABLE', '数据库未连接：流水线不可用');
    reposCache = createRepositories(options.pool, { dataDir: config.dataDir });
    return reposCache;
  }

  interface ResolvedRole {
    readonly gateway: ChatGateway;
    readonly modelId: string | null;
    readonly modelName: string;
    readonly mode: 'byok' | 'platform';
    readonly price: PriceRule | null;
  }

  /** 角色模型 → 网关 + 价目；失败返回 null（由调用方降级，不抛）。 */
  async function gatewayForRole(role: PipelineRole, modelId: string | null): Promise<ResolvedRole | null> {
    const injected =
      role === 'memory'
        ? options.memoryGatewayFactory?.()
        : role === 'auditor'
          ? options.auditorGatewayFactory?.()
          : undefined;
    if (injected !== undefined) {
      return injected === null
        ? null
        : { gateway: injected, modelId, modelName: injected.model, mode: 'byok', price: null };
    }
    if (modelId === null) return null;
    const repos = requireRepos();
    const taskType = role === 'memory' ? 'memory_extract' : 'fullbook_audit';
    const candidates = await resolveChatCandidates(repos, options.vault ?? null, {
      taskType,
      platformKeys: config.platformKeys,
    });
    const chosen = candidates.find((candidate) => candidate.config.id === modelId) ?? candidates[0];
    if (chosen === undefined) return null;
    const priceRow = await repos.prices.resolve(chosen.config.modelName, new Date()).catch(() => null);
    return {
      gateway: chosen.gateway,
      modelId: chosen.config.id,
      modelName: chosen.config.modelName,
      mode: chosen.mode,
      price: priceRow === null ? null : priceRuleFromRow(priceRow),
    };
  }

  async function modelOf(modelId: string | null): Promise<{
    readonly name: string | null;
    readonly capabilities: Record<string, unknown> | null;
  }> {
    if (modelId === null) return { name: null, capabilities: null };
    const rows = await requireRepos().models.listByKind('chat').catch(() => []);
    const hit = rows.find((row) => row.id === modelId);
    return {
      name: hit?.modelName ?? null,
      capabilities: (hit?.capabilities ?? null) as Record<string, unknown> | null,
    };
  }

  async function loadConfig(workId: string): Promise<PipelineConfig> {
    const raw = await requireAuthoring().getPipeline(workId).catch(() => null);
    return normalizePipelineConfig(raw);
  }

  async function getPipeline(workId: string): Promise<PipelineView> {
    const cfg = await loadConfig(workId);
    const warnings: string[] = [];
    const views = {} as Record<PipelineRole, PipelineRoleView>;
    for (const role of PIPELINE_ROLE_ORDER) {
      const modelId = cfg.roles[role];
      const { name, capabilities } = await modelOf(modelId);
      const required = role === 'memory' ? ['file_reference', 'json_schema'] : role === 'auditor' ? ['json_schema'] : ['stream'];
      const missing = required.filter((key) => capabilities?.[key] !== true);
      if (modelId !== null && name === null) {
        warnings.push(`${roleLabel(role)}绑定的模型已删除，请重新选择`);
      }
      if (modelId !== null && name !== null && missing.length > 0) {
        warnings.push(`${roleLabel(role)}「${name}」缺少能力：${missing.join('、')}`);
      }
      views[role] = {
        modelId,
        modelName: name,
        ready: modelId !== null && name !== null && missing.length === 0,
        missingCapabilities: modelId === null || name === null ? [] : missing,
      };
    }
    return {
      config: {
        roles: { ...cfg.roles },
        mode: cfg.mode,
        checkpointEvery: cfg.checkpointEvery,
        auditEvery: cfg.auditEvery,
        postAudit: cfg.postAudit,
        memoryCostCapMicro: cfg.memoryCostCapMicro.toString(),
      },
      roles: views,
      warnings,
      memoryInterval: memoryInterval({ wordCount: 0, mode: cfg.mode, checkpointEvery: cfg.checkpointEvery }),
      auditInterval: auditInterval({ wordCount: 0, auditEvery: cfg.auditEvery }),
    };
  }

  async function putPipeline(workId: string, body: Record<string, unknown>): Promise<PipelineView> {
    const current = await loadConfig(workId);
    if (body.mode !== undefined && body.mode !== 'per_chapter' && body.mode !== 'checkpoint') {
      throw new ApiError(400, 'E_VALIDATION', 'mode 只能是 per_chapter 或 checkpoint');
    }
    for (const [field, min, max] of [
      ['checkpointEvery', 2, 50],
      ['auditEvery', 1, 50],
    ] as const) {
      const value = body[field];
      if (value === undefined) continue;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        throw new ApiError(400, 'E_VALIDATION', `${field} 必须是 ${String(min)}–${String(max)} 的整数`);
      }
    }
    const rolesBody = asRecord(body.roles);
    if (rolesBody !== null) {
      for (const key of Object.keys(rolesBody)) {
        const value = rolesBody[key];
        if (value !== null && typeof value !== 'string') {
          throw new ApiError(400, 'E_VALIDATION', `roles.${key} 必须是模型 ID 字符串或 null`);
        }
      }
    }
    const capFromYuan =
      typeof body.memoryCostCapYuan === 'number' && Number.isFinite(body.memoryCostCapYuan)
        ? BigInt(Math.round(body.memoryCostCapYuan * 1e6))
        : undefined;
    const merged: Record<string, unknown> = {
      roles: { ...current.roles, ...(asRecord(body.roles) ?? {}) },
      mode: typeof body.mode === 'string' ? body.mode : current.mode,
      checkpointEvery: numOr(body.checkpointEvery, current.checkpointEvery),
      auditEvery: numOr(body.auditEvery, current.auditEvery),
      postAudit: typeof body.postAudit === 'boolean' ? body.postAudit : current.postAudit,
      memoryCostCapMicro: bigintOr(capFromYuan ?? body.memoryCostCapMicro, current.memoryCostCapMicro),
    };
    const parsed = normalizePipelineConfig(merged);
    // bigint 不能进 JSON：库里统一存十进制字符串，读取时由 normalize 转回 bigint。
    await requireAuthoring().putPipeline(workId, {
      ...parsed,
      memoryCostCapMicro: parsed.memoryCostCapMicro.toString(),
    } as unknown as Record<string, unknown>);
    return getPipeline(workId);
  }

  function getMemoryFile(workId: string): Promise<MemoryFileState | null> {
    return requireRepos().works.getMemoryFile(workId);
  }

  /** 本地摘要：设定圣经要点 + 近章摘要（记忆官降级时也是主笔的替代输入）。 */
  async function buildDigest(workId: string, chapterNo: number): Promise<string> {
    const chapterStore = requireStore();
    const authoringStore = requireAuthoring();
    const parts: string[] = [];
    const bible = await authoringStore.getLatestBible(workId).catch(() => null);
    if (bible !== null) {
      const chars = bible.characters
        .slice(0, 20)
        .map((item) => `${item.name}：${item.role ?? ''}/${item.identity ?? ''}/${item.traits ?? ''}`);
      const worlds = bible.world.slice(0, 20).map((item) => `${item.name}：${item.rule ?? ''}`);
      if (chars.length > 0) parts.push('【人物】\n' + chars.join('\n'));
      if (worlds.length > 0) parts.push('【世界规则】\n' + worlds.join('\n'));
    }
    const summaries = await chapterStore.getRecentSummaries(workId, chapterNo, 8).catch(() => []);
    if (summaries.length > 0) {
      parts.push(
        '【近章摘要】\n' +
          summaries.map((item) => `第 ${String(item.chapterNo)} 章：${item.summary}`).join('\n'),
      );
    }
    return parts.join('\n\n');
  }

  async function runMemory(input: MemoryRunInput): Promise<MemoryRunOutcome> {
    const cfg = await loadConfig(input.workId);
    const chapterStore = requireStore();
    const repos = requireRepos();
    const interval = memoryInterval({
      wordCount: input.wordCount,
      mode: cfg.mode,
      checkpointEvery: cfg.checkpointEvery,
    });
    const empty: MemoryRunOutcome = {
      enabled: false,
      called: false,
      degraded: false,
      reason: 'not_configured',
      bundle: null,
      hash: null,
      rendered: '',
      tokens: 0,
      trimmed: false,
      modelName: null,
      costMicro: 0n,
      durationMs: 0,
      uploadAttempted: false,
      jsonRetried: false,
      interval,
    };
    if (cfg.roles.memory === null) return empty;

    const resolved = await gatewayForRole('memory', cfg.roles.memory).catch((error: unknown) => {
      logger.warn('记忆官网关解析失败，降级', { err: errorMessage(error) });
      return null;
    });
    if (resolved === null) {
      return {
        ...empty,
        enabled: true,
        degraded: true,
        reason: 'model_error',
        detail: '记忆官模型不可用（未配置或 Key 缺失）',
      };
    }

    const fileState = await repos.works.getMemoryFile(input.workId).catch(() => null);
    const file: MemoryFileRef | null =
      fileState === null
        ? null
        : {
            fileId: fileState.fileId,
            contentHash: fileState.contentHash,
            uploadedAt: fileState.uploadedAt,
            status: fileState.status,
            ...(fileState.lastError === undefined ? {} : { lastError: fileState.lastError }),
            ...(fileState.orphanFileIds === undefined ? {} : { orphanFileIds: fileState.orphanFileIds }),
          };

    const book = await chapterStore
      .getBookText(input.workId, { uptoChapterNo: Math.max(0, input.chapterNo - 1) })
      .catch(() => ({ text: '', chapterNos: [] as number[], chars: 0 }));
    const digest = await buildDigest(input.workId, input.chapterNo);
    const estimate = estimateMemoryTokens({
      memoryContentChars: book.chars,
      digestChars: digest.length,
    });

    const result = await runMemoryStage({
      gateway: resolved.gateway,
      chapterNo: input.chapterNo,
      wordCount: input.wordCount,
      lastMemoryChapterNo: await chapterStore.getLastMemoryChapterNo(input.workId).catch(() => null),
      config: cfg,
      file,
      memoryContent: book.text === '' ? null : book.text,
      ...(options.fileAdapter === undefined ? {} : { adapter: options.fileAdapter }),
      digest,
      estimatedCostMicro: costOf(resolved.price, estimate.tokensIn, estimate.tokensOut),
    });

    // 文件登记（orphan 合并；内容与状态都写回，便于 /doctor 排查）。
    if (result.file !== null && result.file.fileId !== (file?.fileId ?? null)) {
      await repos.works
        .updateMemoryFile(input.workId, {
          fileId: result.file.fileId,
          contentHash: result.file.contentHash,
          uploadedAt: result.file.uploadedAt,
          status: result.file.status,
          lastError: result.file.lastError ?? null,
          orphanFileIds: [...(file?.orphanFileIds ?? []), ...result.orphanFileIds],
        })
        .catch((error: unknown) => logger.warn('记忆文件登记失败', { err: errorMessage(error) }));
    }

    const costMicro = costOf(resolved.price, result.usage.tokensIn, result.usage.tokensOut);
    if (result.called) {
      await repos.usage
        .record({
          workId: input.workId,
          chapterId: input.chapterId,
          ...(input.taskId === null || input.taskId === undefined ? {} : { taskId: input.taskId }),
          ...(input.generationId === null || input.generationId === undefined
            ? {}
            : { generationId: input.generationId }),
          modelId: resolved.modelId,
          mode: resolved.mode,
          role: 'memory',
          tokensIn: result.usage.tokensIn,
          tokensOut: result.usage.tokensOut,
          costMicro,
        })
        .catch((error: unknown) => logger.warn('记忆官用量记账失败', { err: errorMessage(error) }));
    }

    let bundleOutput: Pick<MemoryRunOutcome, 'bundle' | 'hash' | 'rendered' | 'tokens' | 'trimmed'> = {
      bundle: null,
      hash: null,
      rendered: '',
      tokens: 0,
      trimmed: false,
    };
    if (result.bundle !== undefined && result.hash !== undefined) {
      const tokens = constraintBundleTokens(result.bundle);
      const trimmed = result.trimmed ?? false;
      bundleOutput = {
        bundle: result.bundle,
        hash: result.hash,
        rendered: renderConstraintBundle(result.bundle),
        tokens,
        trimmed,
      };
      await chapterStore
        .saveConstraintBundle({
          chapterId: input.chapterId,
          bundle: result.bundle as unknown as Record<string, unknown>,
          hash: result.hash,
          ...(input.generationId === null || input.generationId === undefined
            ? {}
            : { generationId: input.generationId }),
          tokens,
          trimmed,
        })
        .catch((error: unknown) => logger.warn('约束包落库失败', { err: errorMessage(error) }));
    }

    return {
      enabled: true,
      called: result.called,
      degraded: result.degraded,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      ...(result.detail === undefined ? {} : { detail: result.detail }),
      ...bundleOutput,
      modelName: resolved.modelName,
      costMicro,
      durationMs: result.durationMs,
      uploadAttempted: result.uploadAttempted,
      jsonRetried: result.jsonRetried,
      interval,
    };
  }

  async function lastAuditChapterNo(workId: string): Promise<number | null> {
    const events = await requireRepos()
      .events.listByName(AUDIT_EVENT, { workId, limit: 20 })
      .catch(() => []);
    let max: number | null = null;
    for (const event of events) {
      const no = (event.props as { chapterNo?: unknown } | null)?.chapterNo;
      if (typeof no === 'number' && (max === null || no > max)) max = no;
    }
    return max;
  }

  /** 全书巡检：只追加 `consistency_issues`（detector=`fullbook_llm`），不改章节状态。 */
  async function runAudit(input: AuditRunInput): Promise<AuditRunOutcome> {
    const cfg = await loadConfig(input.workId);
    const chapterStore = requireStore();
    const repos = requireRepos();

    const skip = (reason: AuditRunOutcome['skippedReason']): AuditRunOutcome => ({
      ran: false,
      status: 'skipped',
      ...(reason === undefined ? {} : { skippedReason: reason }),
      issueCount: 0,
      summary: null,
      modelName: null,
      costMicro: 0n,
      durationMs: 0,
      fromChapter: 0,
      toChapter: 0,
    });

    if (cfg.roles.auditor === null) return skip('not_configured');
    const decision = shouldAudit({
      chapterNo: input.chapterNo,
      lastAuditChapterNo: await lastAuditChapterNo(input.workId),
      wordCount: input.wordCount,
      postAudit: cfg.postAudit,
      auditEvery: cfg.auditEvery,
    });
    if (input.force !== true && !decision.call) return skip('interval_not_reached');

    const resolved = await gatewayForRole('auditor', cfg.roles.auditor).catch((error: unknown) => {
      logger.warn('巡检官网关解析失败，跳过巡检', { err: errorMessage(error) });
      return null;
    });
    if (resolved === null) return skip('not_configured');

    const span = Math.max(2, Math.min(input.chapterNo, decision.interval));
    const fromChapter = Math.max(1, input.chapterNo - span + 1);
    const book = await chapterStore
      .getBookText(input.workId, { uptoChapterNo: input.chapterNo, maxChars: 120_000 })
      .catch(() => ({ text: '', chapterNos: [] as number[], chars: 0 }));
    const chapters = sliceBook(book.text, fromChapter, input.chapterNo);
    const memoryFile = await repos.works.getMemoryFile(input.workId).catch(() => null);
    const bundle =
      input.chapterId === null || input.chapterId === undefined
        ? null
        : await chapterStore.getConstraintBundle(input.chapterId).catch(() => null);

    const outcome = await runFullbookAudit({
      gateway: resolved.gateway,
      fileId: memoryFile?.fileId ?? null,
      fromChapter,
      toChapter: input.chapterNo,
      chapters,
      ...(bundle === null ? {} : { constraintBundleHash: bundle.hash }),
    });

    const issueCount =
      outcome.issues.length === 0
        ? 0
        : await chapterStore.createConsistencyIssues(
            outcome.issues.map((issue) => ({
              workId: input.workId,
              chapterId: input.chapterId ?? null,
              versionId: input.versionId ?? null,
              dimension: issue.dimension,
              severity: issue.severity,
              quote: issue.quote,
              evidence: issue.evidence as unknown as Record<string, unknown>,
            })),
          );

    const costMicro = costOf(resolved.price, outcome.usage.tokensIn, outcome.usage.tokensOut);
    await repos.usage
      .record({
        workId: input.workId,
        ...(input.chapterId === null || input.chapterId === undefined ? {} : { chapterId: input.chapterId }),
        modelId: resolved.modelId,
        mode: resolved.mode,
        role: 'auditor',
        tokensIn: outcome.usage.tokensIn,
        tokensOut: outcome.usage.tokensOut,
        costMicro,
      })
      .catch((error: unknown) => logger.warn('巡检用量记账失败', { err: errorMessage(error) }));
    await repos.events
      .record({
        name: AUDIT_EVENT,
        workId: input.workId,
        ...(input.chapterId === null || input.chapterId === undefined ? {} : { chapterId: input.chapterId }),
        props: {
          chapterNo: input.chapterNo,
          fromChapter,
          toChapter: input.chapterNo,
          issueCount,
          status: outcome.status,
          modelName: resolved.modelName,
          trigger: input.force === true ? 'manual' : 'auto',
        },
      })
      .catch(() => undefined);

    return {
      ran: true,
      status: outcome.status,
      issueCount,
      summary: outcome.summary ?? null,
      modelName: resolved.modelName,
      costMicro,
      durationMs: outcome.durationMs,
      fromChapter,
      toChapter: input.chapterNo,
    };
  }

  function listIssues(workId: string, input: { detector?: string; status?: string; limit?: number }) {
    return requireStore().listConsistencyIssues({
      workId,
      ...(input.detector === undefined ? {} : { detector: input.detector }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    });
  }

  return { getPipeline, putPipeline, getMemoryFile, runMemory, runAudit, listIssues, loadConfig };
}

export type PipelineRuntime = ReturnType<typeof createPipelineRuntime>;
export type { MemoryFileAdapter };
