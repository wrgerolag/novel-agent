import { asRecord as asRecordBridge } from '../lib/as-record';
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

import { createHash } from 'node:crypto';

import {
  auditInterval,
  createOpenAiCompatibleFileAdapter,
  constraintBundleTokens,
  computeCostMicro,
  estimateMemoryTokens,
  priceRuleFromRow,
  pickCapableRoleModel,
  memoryInterval,
  normalizePipelineConfig,
  resolveAuditTimeoutMs,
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
  type AuditRunRecord,
  type AuthoringStore,
  type ChapterStore,
  type KeyVault,
  type MemoryFileState,
  type PgPool,
  type RepositorySet,
  type WorkDeleteSnapshot,
} from '@novel/storage';

import { resolveAuditFileId } from './audit-file';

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
    /** 生成前检索规划（A+B 的 B 层）：off / auto（仅重仿写档）/ always。 */
    readonly referencePlanning: PipelineConfig['referencePlanning'];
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
  /** 手动刷新：跳过频率策略（S2-QA-07「手动刷新 = 1 次调用」）。 */
  readonly force?: boolean;
}

export interface MemoryRunOutcome {
  readonly enabled: boolean;
  readonly called: boolean;
  readonly degraded: boolean;
  readonly reason?: MemoryDegradeReason | 'not_configured';
  readonly detail?: string;
  readonly bundle: ConstraintBundle | null;
  readonly hash: string | null;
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
  /** 显式范围（手动巡检）：给出时优先于按频率推导的窗口。 */
  readonly fromChapter?: number;
  readonly toChapter?: number;
  /** 巡检运行 ID（写入 consistency_issues.audit_run_id）。 */
  readonly auditRunId?: string | null;
  /** 自动巡检绑定的生成 ID（成本按生成归集；手动巡检为空）。 */
  readonly generationId?: string | null;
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
  /** 本次实际使用的约束包 hash（S2-API-03：随巡检记录返回）。 */
  readonly constraintBundleHash: string | null;
  /** 问题涉及的章号（去重升序，S2-API-03 的 crossChapterRefs）。 */
  readonly crossChapterRefs: readonly number[];
}

/** 记忆文件视图（脱敏；S2-API-03）。 */
export interface MemoryFileView {
  readonly fileId: string | null;
  readonly contentHash: string | null;
  readonly uploadedAt: string | null;
  readonly stale: boolean;
  readonly lastError: string | null;
  readonly orphanFileIds: readonly string[];
  readonly sizeBytes?: number;
  /** 上传该文件的模型端点；检察官绑在别的端点时不会带这个 file-id（跨厂商守卫）。 */
  readonly provider?: string;
  readonly baseUrl?: string;
}

export interface MemoryRefreshResult {
  readonly taskId: string;
  readonly deduped: boolean;
  readonly contentHash: string;
}

export interface AuditStartResult {
  readonly auditId: string;
  readonly taskId: string;
  readonly status: string;
}

export interface AuditView {
  readonly audit: {
    readonly id: string;
    readonly workId: string;
    readonly taskId: string | null;
    readonly status: AuditRunRecord['status'];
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
  readonly issues: readonly Record<string, unknown>[];
}

const AUDIT_EVENT = 'fullbook_audit';
const PIPELINE_ROLE_ORDER: readonly PipelineRole[] = ['memory', 'writer', 'auditor'];

function roleLabel(role: PipelineRole): string {
  return role === 'memory' ? '记忆官' : role === 'writer' ? '主笔' : '巡检官';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'E_AUDIT_FAILED';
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
  const jobs = new Set<Promise<void>>();

  function track(job: Promise<void>): void {
    const guarded = job.catch((error: unknown) => {
      logger.error('流水线后台任务异常', { err: errorMessage(error) });
    });
    jobs.add(guarded);
    void guarded.finally(() => jobs.delete(guarded));
  }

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
    /** 巡检调用超时；注入网关（测试）拿不到模型配置时为 null = 用 ai-engine 默认。 */
    readonly timeoutMs: number | null;
    /** 该角色模型的上游端点；注入网关拿不到时为 null（未知不参与同源判断）。 */
    readonly baseUrl: string | null;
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
        : {
            gateway: injected,
            modelId,
            modelName: injected.model,
            mode: 'byok',
            price: null,
            timeoutMs: null,
            baseUrl: null,
          };
    }
    const repos = requireRepos();
    const taskType = role === 'memory' ? 'memory_extract' : 'fullbook_audit';
    const candidates = await resolveChatCandidates(repos, options.vault ?? null, {
      taskType,
      platformKeys: config.platformKeys,
    });
    // 没显式绑定角色不等于不想跑：路由里有能力齐全的模型就自动触发（作者在本机配好模型
    // 不该再去流水线面板逐个绑一遍）。已经绑定过就尊重选择，能力不足由 getPipeline 的
    // warnings 说明，不擅自换掉作者点名的模型。
    let chosen;
    if (modelId === null) {
      const capable = pickCapableRoleModel(candidates.map((candidate) => candidate.config), role);
      chosen = capable === null ? undefined : candidates.find((candidate) => candidate.config.id === capable.id);
    } else {
      chosen = candidates.find((candidate) => candidate.config.id === modelId) ?? candidates[0];
    }
    if (chosen === undefined) return null;
    const priceRow = await repos.prices.resolve(chosen.config.modelName, new Date()).catch(() => null);
    return {
      gateway: chosen.gateway,
      modelId: chosen.config.id,
      modelName: chosen.config.modelName,
      mode: chosen.mode,
      price: priceRow === null ? null : priceRuleFromRow(priceRow),
      timeoutMs: resolveAuditTimeoutMs(chosen.config.capabilities),
      baseUrl: chosen.config.baseUrl,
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

  const REQUIRED_CAPABILITIES: Readonly<Record<PipelineRole, readonly string[]>> = {
    memory: ['file_reference', 'json_schema'],
    writer: ['stream'],
    auditor: ['json_schema'],
  };

  /**
   * PUT 前置校验（S2-API-03）：能力不足 → 409 `E_PIPELINE_ROLE_MISSING`，**调用方据此不落库**。
   * 未绑定的角色不算错（允许只用主笔）。
   */
  async function assertRoleCapabilities(
    roles: Readonly<Record<PipelineRole, string | null>>,
  ): Promise<void> {
    const problems: string[] = [];
    for (const role of PIPELINE_ROLE_ORDER) {
      const modelId = roles[role];
      if (modelId === null) continue;
      const { name, capabilities } = await modelOf(modelId);
      if (name === null) {
        problems.push(`${roleLabel(role)}绑定的模型不存在或已删除`);
        continue;
      }
      const missing = REQUIRED_CAPABILITIES[role].filter((key) => capabilities?.[key] !== true);
      if (missing.length > 0) {
        problems.push(`${roleLabel(role)}「${name}」缺少能力：${missing.join('、')}`);
      }
    }
    if (problems.length > 0) {
      throw new ApiError(409, 'E_PIPELINE_ROLE_MISSING', `角色能力不足，未保存：${problems.join('；')}`, {
        problems,
      });
    }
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
        referencePlanning: cfg.referencePlanning,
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
    if (
      body.referencePlanning !== undefined &&
      body.referencePlanning !== 'off' &&
      body.referencePlanning !== 'auto' &&
      body.referencePlanning !== 'always'
    ) {
      throw new ApiError(400, 'E_VALIDATION', 'referencePlanning 只能是 off / auto / always');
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
      referencePlanning:
        typeof body.referencePlanning === 'string' ? body.referencePlanning : current.referencePlanning,
    };
    const parsed = normalizePipelineConfig(merged);
    // 能力位先行校验：不通过直接 409，**绝不部分落库**（S2-API-03）。
    await assertRoleCapabilities(parsed.roles);
    // bigint 不能进 JSON：库里统一存十进制字符串，读取时由 normalize 转回 bigint。
    await requireAuthoring().putPipeline(workId, asRecordBridge({
      ...parsed,
      memoryCostCapMicro: parsed.memoryCostCapMicro.toString(),
    }));
    return getPipeline(workId);
  }

  /** fileId 脱敏：保留首尾各 4 位，中间打码（S2-API-03：响应不含完整 file-id）。 */
  function maskFileId(fileId: string): string {
    const clean = fileId.trim();
    if (clean === '') return '****';
    if (clean.length <= 8) return '****';
    return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
  }

  async function getMemoryFileView(workId: string): Promise<MemoryFileView> {
    const state = await requireRepos().works.getMemoryFile(workId);
    if (state === null) {
      return {
        fileId: null,
        contentHash: null,
        uploadedAt: null,
        stale: false,
        lastError: null,
        orphanFileIds: [],
      };
    }
    return {
      fileId: state.fileId.trim() === '' ? null : maskFileId(state.fileId),
      contentHash: state.contentHash,
      uploadedAt: state.uploadedAt,
      stale: state.status === 'stale' || state.fileId.trim() === '',
      lastError: state.lastError ?? null,
      orphanFileIds: state.orphanFileIds ?? [],
      ...(state.sizeBytes === undefined ? {} : { sizeBytes: state.sizeBytes }),
      ...(state.provider === undefined ? {} : { provider: state.provider }),
      ...(state.baseUrl === undefined ? {} : { baseUrl: state.baseUrl }),
    };
  }

  /** 记忆文件适配器：优先注入（测试），否则按记忆官模型配置装配 OpenAI 兼容 Files API。 */
  async function resolveFileAdapter(
    modelId: string | null,
  ): Promise<{ readonly adapter: MemoryFileAdapter; readonly provider: string; readonly baseUrl: string } | null> {
    if (options.fileAdapter !== undefined) return { adapter: options.fileAdapter, provider: 'injected', baseUrl: '' };
    if (modelId === null) return null;
    const candidates = await resolveChatCandidates(requireRepos(), options.vault ?? null, {
      taskType: 'memory_extract',
      platformKeys: config.platformKeys,
    });
    const chosen = candidates.find((candidate) => candidate.config.id === modelId);
    if (chosen === undefined) return null;
    const capabilities = chosen.config.capabilities as Record<string, unknown> | null;
    if (capabilities?.file_reference !== true) return null;
    const baseUrl = chosen.config.baseUrl ?? '';
    if (baseUrl.trim() === '') return null;
    return {
      adapter: createOpenAiCompatibleFileAdapter({ baseUrl, apiKey: chosen.apiKey }),
      provider: chosen.config.provider,
      baseUrl,
    };
  }

  async function writeAuditLog(
    action: string,
    target: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    if (options.pool === null) return;
    await options.pool
      .query(
        `INSERT INTO audit_log (actor, action, target, detail_json) VALUES ('system', $1, $2, $3::jsonb)`,
        [action, target, JSON.stringify(detail)],
      )
      .catch((error: unknown) => logger.warn('审计日志写入失败', { action, err: errorMessage(error) }));
  }

  /** 立即置任务的某 step 失败（异步刷新/巡检失败时用；不改章节状态）。 */
  async function failJob(
    taskId: string,
    unitKey: string,
    errorCode: string,
    message: string,
  ): Promise<void> {
    const repos = requireRepos();
    await repos.tasks.failStep(taskId, unitKey, { errorCode, message }).catch(() => undefined);
    const current = await repos.tasks.getById(taskId).catch(() => null);
    if (current !== null && current.status !== 'failed' && current.status !== 'completed') {
      await repos.tasks.updateStatus(taskId, current.rowVersion, 'failed').catch(() => undefined);
    }
  }

  /**
   * 刷新记忆文件（S2-API-03）：上传全书 → 登记新 file-id → 删旧文件（失败进 orphan）。
   * 幂等：同一 contentHash 30s 内重复请求复用同一个 taskId。
   */
  async function refreshMemoryFile(workId: string): Promise<MemoryRefreshResult> {
    const cfg = await loadConfig(workId);
    if (cfg.roles.memory === null) {
      throw new ApiError(409, 'E_PIPELINE_ROLE_MISSING', '未绑定记忆官，无法刷新记忆文件');
    }
    const { name, capabilities } = await modelOf(cfg.roles.memory);
    if (name === null) {
      throw new ApiError(409, 'E_PIPELINE_ROLE_MISSING', '记忆官绑定的模型不存在或已删除');
    }
    if (capabilities?.file_reference !== true) {
      throw new ApiError(409, 'E_PIPELINE_ROLE_MISSING', '记忆官模型缺少 file_reference 能力');
    }
    const owner = await resolveFileAdapter(cfg.roles.memory);
    if (owner === null) {
      throw new ApiError(409, 'E_PIPELINE_ROLE_MISSING', '记忆官模型不可用（Key 缺失或未配置）');
    }
    const chapterStore = requireStore();
    const repos = requireRepos();
    // 记忆官看到的是「当前要写的章之前」的全部正文；刷新与提取必须用同一份内容，
    // 否则会因 hash 不同而重复上传（S2-QA-07 ⑤ 只允许一次上传）。
    const book = await chapterStore.getBookText(workId, { maxChars: 1_000_000 });
    const latestNo = book.chapterNos[book.chapterNos.length - 1];
    if (latestNo === undefined) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '还没有可上传的正文（先完成至少一章）');
    }
    const prior =
      latestNo > 1
        ? await chapterStore.getBookText(workId, { uptoChapterNo: latestNo - 1, maxChars: 1_000_000 })
        : { text: '', chapterNos: [] as readonly number[], chars: 0 };
    if (prior.chars === 0) {
      throw new ApiError(409, 'E_STATE_CONFLICT', '还没有可上传的前文（至少完成一章；第 1 章的记忆官只用本地摘要）');
    }
    const contentHash = createHash('sha256').update(prior.text, 'utf8').digest('hex');
    const recent = await chapterStore.findRecentTask({
      workId,
      type: 'memory_refresh',
      payloadKey: 'contentHash',
      payloadValue: contentHash,
      withinSeconds: 30,
    });
    if (recent !== null) {
      return { taskId: recent.id, deduped: true, contentHash };
    }
    const task = await repos.tasks.create({
      workId,
      type: 'memory_refresh',
      totalUnits: 1,
      payload: { contentHash },
    });
    const unitKey = 'memory-refresh';
    await repos.tasks.addStep({ taskId: task.id, unitKey });
    track(runMemoryRefreshJob({ taskId: task.id, unitKey, workId, contentHash, text: prior.text, owner }));
    return { taskId: task.id, deduped: false, contentHash };
  }

  async function runMemoryRefreshJob(input: {
    readonly taskId: string;
    readonly unitKey: string;
    readonly workId: string;
    readonly contentHash: string;
    readonly text: string;
    readonly owner: { readonly adapter: MemoryFileAdapter; readonly provider: string; readonly baseUrl: string };
  }): Promise<void> {
    const repos = requireRepos();
    const state = await repos.works.getMemoryFile(input.workId).catch(() => null);
    try {
      await repos.tasks.start(input.taskId);
      await repos.tasks.startStep(input.taskId, input.unitKey);
      const uploaded = await input.owner.adapter.uploadFile({
        name: `novel-${input.workId.slice(0, 8)}.txt`,
        content: input.text,
        contentHash: input.contentHash,
      });
      const orphans: string[] = [];
      const retry = [...new Set([state?.fileId ?? '', ...(state?.orphanFileIds ?? [])])].filter(
        (fileId) => fileId.trim() !== '' && fileId !== uploaded.fileId,
      );
      for (const fileId of retry) {
        try {
          await input.owner.adapter.deleteFile(fileId);
        } catch {
          orphans.push(fileId);
        }
      }
      const sizeBytes = Buffer.byteLength(input.text, 'utf8');
      await repos.works.updateMemoryFile(input.workId, {
        fileId: uploaded.fileId,
        contentHash: input.contentHash,
        uploadedAt: new Date().toISOString(),
        sizeBytes,
        status: 'active',
        lastError: null,
        orphanFileIds: orphans,
        provider: input.owner.provider,
        baseUrl: input.owner.baseUrl,
      });
      await writeAuditLog('memory_file_refresh', input.workId, {
        status: 'ok',
        contentHash: input.contentHash,
        fileId: maskFileId(uploaded.fileId),
        sizeBytes,
        orphans: orphans.length,
      });

      // 上传后立即提取一次约束包（手动刷新 = 1 次记忆调用，跳过频率策略）。
      const book = await requireStore().getBookText(input.workId).catch(() => null);
      const latestNo = book === null ? undefined : book.chapterNos[book.chapterNos.length - 1];
      if (latestNo !== undefined) {
        const latest = await requireStore().getChapterBodyByNo(input.workId, latestNo);
        if (latest !== null) {
          await runMemory({
            workId: input.workId,
            chapterId: latest.chapterId,
            chapterNo: latestNo,
            wordCount: await requireStore().getWorkWordCount(input.workId).catch(() => 0),
            force: true,
          }).catch((error: unknown) =>
            logger.warn('手动刷新后的记忆提取失败（文件已更新）', { err: errorMessage(error) }),
          );
        }
      }

      await repos.tasks.complete(input.taskId);
    } catch (error) {
      const message = errorMessage(error);
      if (state !== null) {
        await repos.works
          .updateMemoryFile(input.workId, { ...state, status: 'stale', lastError: message.slice(0, 300) })
          .catch(() => undefined);
      }
      await writeAuditLog('memory_file_refresh', input.workId, {
        status: 'failed',
        contentHash: input.contentHash,
        error: message.slice(0, 200),
      });
      await failJob(input.taskId, input.unitKey, 'E_MEMORY_FILE_FAILED', message);
    }
  }

  /**
   * 删除记忆文件（S2-API-03）：尽力删远端（含 orphan）；失败 → 502 但**本地 active 登记仍清空**，
   * 失败 id 留在 orphanFileIds 供重试。
   */
  async function deleteMemoryFile(
    workId: string,
  ): Promise<{ deleted: true; orphans: readonly string[] }> {
    const repos = requireRepos();
    const state = await repos.works.getMemoryFile(workId).catch(() => null);
    if (state === null) return { deleted: true, orphans: [] };
    const cfg = await loadConfig(workId).catch(() => null);
    const owner = await resolveFileAdapter(cfg?.roles.memory ?? null).catch(() => null);
    const ids = [...new Set([state.fileId, ...(state.orphanFileIds ?? [])])].filter(
      (fileId) => fileId.trim() !== '',
    );
    if (ids.length === 0) {
      await repos.works.updateMemoryFile(workId, null);
      return { deleted: true, orphans: [] };
    }
    if (owner === null) {
      await repos.works.updateMemoryFile(workId, {
        ...state,
        fileId: '',
        status: 'stale',
        lastError: 'adapter_unavailable',
        orphanFileIds: ids,
      });
      throw new ApiError(502, 'E_MEMORY_FILE_FAILED', '文件服务不可用，远端文件未删除；已保留待重试记录', {
        orphanFileIds: ids,
      });
    }
    const failed: string[] = [];
    for (const fileId of ids) {
      try {
        await owner.adapter.deleteFile(fileId);
      } catch {
        failed.push(fileId);
      }
    }
    if (failed.length > 0) {
      await repos.works.updateMemoryFile(workId, {
        ...state,
        fileId: '',
        status: 'stale',
        lastError: 'delete_failed',
        orphanFileIds: failed,
      });
      await writeAuditLog('memory_file_delete', workId, { status: 'failed', failed: failed.length });
      throw new ApiError(
        502,
        'E_MEMORY_FILE_FAILED',
        `远端文件删除失败（${String(failed.length)} 个），已保留待重试`,
        { orphanFileIds: failed },
      );
    }
    await repos.works.updateMemoryFile(workId, null);
    await writeAuditLog('memory_file_delete', workId, { status: 'ok', deleted: ids.length });
    return { deleted: true, orphans: [] };
  }

  /**
   * 删除作品钩子：尽力清远端；失败不抛出，不阻断删除。
   * 真删除后 works 与 work_settings 行都已消失，`snapshot` 带出远端文件登记
   * 和记忆官型号（没有型号就解析不出文件适配器，会漏删远端文件）：
   * 这时既不回库读（读不到），也不回写 orphan 登记（行不存在），只能把待清理的
   * file-id 记进日志。不传 snapshot 时回落到读库路径，兼容单独调用与老数据。
   */
  async function cleanupWorkMemory(workId: string, snapshot?: WorkDeleteSnapshot): Promise<void> {
    try {
      const repos = requireRepos();
      const canPersist = snapshot === undefined;
      let state: MemoryFileState | null = snapshot?.memoryFile ?? null;
      if (canPersist) {
        state = await repos.works.getMemoryFile(workId).catch(() => null);
        if (state === null && options.pool !== null) {
          const raw = await options.pool
            .query<{ memory_file_json: MemoryFileState | null }>(
              'SELECT memory_file_json FROM works WHERE id = $1',
              [workId],
            )
            .catch(() => null);
          state = raw?.rows[0]?.memory_file_json ?? null;
        }
      }
      if (state === null) return;
      // 真删后 loadConfig 会因设置行消失回落到 memory=null，适配器解析不出来；型号走快照。
      let memoryModelId: string | null;
      if (snapshot !== undefined) {
        memoryModelId = snapshot.memoryModelId;
      } else {
        memoryModelId = (await loadConfig(workId).catch(() => null))?.roles.memory ?? null;
      }
      const owner = await resolveFileAdapter(memoryModelId).catch(() => null);
      const ids = [...new Set([state.fileId, ...(state.orphanFileIds ?? [])])].filter(
        (fileId) => fileId.trim() !== '',
      );
      if (owner !== null) {
        const failed: string[] = [];
        for (const fileId of ids) {
          try {
            await owner.adapter.deleteFile(fileId);
          } catch {
            failed.push(fileId);
          }
        }
        if (failed.length > 0) {
          if (canPersist) {
            await repos.works
              .updateMemoryFile(workId, { ...state, fileId: '', status: 'stale', lastError: 'delete_failed', orphanFileIds: failed })
              .catch(() => undefined);
          }
          logger.warn(
            canPersist
              ? '删除作品时远端记忆文件清理失败（已登记 orphan）'
              : '真删作品后远端记忆文件清理失败（作品行已不存在，file-id 仅日志留痕）',
            { workId, failed: failed.length, fileIds: failed },
          );
          return;
        }
      } else if (ids.length > 0) {
        if (canPersist) {
          await repos.works
            .updateMemoryFile(workId, { ...state, fileId: '', status: 'stale', lastError: 'adapter_unavailable', orphanFileIds: ids })
            .catch(() => undefined);
        }
        logger.warn('删除作品时无文件适配器（真删路径仅日志留痕）', {
          workId,
          orphans: ids.length,
          fileIds: ids,
        });
        return;
      }
      if (canPersist) await repos.works.updateMemoryFile(workId, null);
    } catch (error) {
      logger.warn('删除作品时远端记忆文件清理失败', {
        workId,
        err: errorMessage(error),
      });
    }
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
      tokens: 0,
      trimmed: false,
      modelName: null,
      costMicro: 0n,
      durationMs: 0,
      uploadAttempted: false,
      jsonRetried: false,
      interval,
    };
    const resolved = await gatewayForRole('memory', cfg.roles.memory).catch((error: unknown) => {
      logger.warn('记忆官网关解析失败，降级', { err: errorMessage(error) });
      return null;
    });
    if (resolved === null) {
      // 没绑定、路由里也没有能力齐全的候选 → 静默不跑（不发警告，避免每章刷噪音）；
      // 绑定过却解析不到 → 才是真降级，必须让作者看见。
      if (cfg.roles.memory === null) return empty;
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
    // 自动记忆阶段也必须能上传：以前只有手动「刷新记忆文件」会装配适配器，
    // 于是写完新章后 fileId 一直停在旧内容上，检察官带过去的是过期全书。
    // 注入优先（测试），否则按记忆官配置装配同一套 OpenAI 兼容 Files API；
    // 是否真的重传由 `memory.ts` 的 contentHash 比对决定，正文没变就不会重复上传。
    const owner =
      options.fileAdapter === undefined
        ? await resolveFileAdapter(cfg.roles.memory).catch(() => null)
        : null;
    const adapter = options.fileAdapter ?? owner?.adapter ?? null;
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
      ...(adapter === null ? {} : { adapter }),
      digest,
      estimatedCostMicro: costOf(resolved.price, estimate.tokensIn, estimate.tokensOut),
      ...(input.force === true ? { force: true } : {}),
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
          // 自动装配时登记来源端点；注入适配器（测试）不写，保持既有登记形状不变
          ...(owner === null ? {} : { provider: owner.provider, baseUrl: owner.baseUrl }),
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

    let bundleOutput: Pick<MemoryRunOutcome, 'bundle' | 'hash' | 'tokens' | 'trimmed'> = {
      bundle: null,
      hash: null,
      tokens: 0,
      trimmed: false,
    };
    if (result.bundle !== undefined && result.hash !== undefined) {
      const tokens = constraintBundleTokens(result.bundle);
      const trimmed = result.trimmed ?? false;
      bundleOutput = {
        bundle: result.bundle,
        hash: result.hash,
        tokens,
        trimmed,
      };
      await chapterStore
        .saveConstraintBundle({
          chapterId: input.chapterId,
          bundle: asRecordBridge(result.bundle),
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
      fromChapter: input.fromChapter ?? 0,
      toChapter: input.toChapter ?? 0,
      constraintBundleHash: null,
      crossChapterRefs: [],
    });

    // 未绑定巡检官不再在这里直接判死：路由里有 json_schema 能力的模型就自动接管，
    // 解析不到时由下面 `skip('not_configured')` 统一收口（与记忆官同一口径）。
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
    // 手动巡检可指定范围；未指定时按频率窗口推导（与自动巡检口径一致）。
    const toChapter = input.toChapter ?? input.chapterNo;
    const fromChapter = input.fromChapter ?? Math.max(1, input.chapterNo - span + 1);
    if (toChapter < fromChapter) {
      throw new ApiError(400, 'E_VALIDATION', 'toChapter 必须 ≥ fromChapter');
    }
    const book = await chapterStore
      .getBookText(input.workId, { fromChapterNo: fromChapter, uptoChapterNo: toChapter, maxChars: 120_000 })
      .catch(() => ({ text: '', chapterNos: [] as number[], chars: 0 }));
    const chapters = sliceBook(book.text, fromChapter, toChapter);
    const memoryFile = await repos.works.getMemoryFile(input.workId).catch(() => null);
    // 跨厂商守卫：file-id 是上传方账号内的标识。记忆官在 A 家、检察官在 B 家时，
    // 把 A 家的 fileId 塞进 B 家的请求，每次巡检都会失败并记成 skipped——
    // 端点不同源就不带文件，巡检退回「只看窗口」这种确实有用的形态。
    const fileIdForAudit = resolveAuditFileId(memoryFile, resolved.baseUrl);
    if (
      memoryFile !== null &&
      memoryFile.fileId.trim() !== '' &&
      fileIdForAudit === null &&
      resolved.baseUrl !== null
    ) {
      logger.warn('记忆文件与检察官端点不同源，本次巡检不带 file-id', {
        fileProvider: memoryFile.provider ?? null,
        fileBaseUrl: memoryFile.baseUrl ?? null,
        auditorBaseUrl: resolved.baseUrl,
      });
    }
    // 约束包追溯：显式 chapterId 优先；手动巡检按 toChapter 反查该章。
    const bundleChapterId =
      input.chapterId ??
      (await chapterStore
        .getChapterBodyByNo(input.workId, toChapter)
        .then((row) => row?.chapterId ?? null)
        .catch(() => null));
    const bundle =
      bundleChapterId === null
        ? null
        : await chapterStore.getConstraintBundle(bundleChapterId).catch(() => null);

    const outcome = await runFullbookAudit({
      gateway: resolved.gateway,
      fileId: fileIdForAudit,
      fromChapter,
      toChapter,
      chapters,
      ...(resolved.timeoutMs === null ? {} : { timeoutMs: resolved.timeoutMs }),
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
              evidence: asRecordBridge(issue.evidence),
              ...(input.auditRunId === null || input.auditRunId === undefined
                ? {}
                : { auditRunId: input.auditRunId }),
            })),
          );

    // 跨章引用：问题标注的章号（去重升序），供 GET /audits/{id} 直接展示。
    const crossChapterRefs = [
      ...new Set(
        outcome.issues
          .map((issue) => issue.chapterNo)
          .filter((no): no is number => typeof no === 'number' && no > 0),
      ),
    ].sort((a, b) => a - b);

    const costMicro = costOf(resolved.price, outcome.usage.tokensIn, outcome.usage.tokensOut);
    await repos.usage
      .record({
        workId: input.workId,
        ...(input.chapterId === null || input.chapterId === undefined ? {} : { chapterId: input.chapterId }),
        ...(input.generationId === null || input.generationId === undefined
          ? {}
          : { generationId: input.generationId }),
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
          toChapter,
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
      toChapter,
      constraintBundleHash: bundle?.hash ?? null,
      crossChapterRefs,
    };
  }

  /** 手动巡检：建任务 + 巡检运行记录，异步执行（S2-API-03）。 */
  async function startAudit(
    workId: string,
    body: Record<string, unknown>,
  ): Promise<AuditStartResult> {
    const chapterStore = requireStore();
    const repos = requireRepos();
    const from = Number(body.fromChapter ?? body.from_chapter);
    const to = Number(body.toChapter ?? body.to_chapter);
    if (!Number.isInteger(from) || from < 1) {
      throw new ApiError(400, 'E_VALIDATION', 'fromChapter 必传且必须是正整数');
    }
    if (!Number.isInteger(to) || to < from) {
      throw new ApiError(400, 'E_VALIDATION', 'toChapter 必传且必须 ≥ fromChapter');
    }
    const scope = typeof body.scope === 'string' ? body.scope : 'fullbook';
    if (scope !== 'fullbook') {
      throw new ApiError(400, 'E_VALIDATION', 'scope 只支持 fullbook');
    }
    const task = await repos.tasks.create({
      workId,
      type: 'audit',
      totalUnits: 1,
      payload: { fromChapter: from, toChapter: to, scope },
    });
    const audit = await chapterStore.createAuditRun({ workId, taskId: task.id, fromChapter: from, toChapter: to });
    const unitKey = 'audit';
    await repos.tasks.addStep({ taskId: task.id, unitKey });
    track(runAuditJob({ taskId: task.id, unitKey, workId, auditId: audit.id, from, to }));
    return { auditId: audit.id, taskId: task.id, status: 'queued' };
  }

  async function runAuditJob(input: {
    readonly taskId: string;
    readonly unitKey: string;
    readonly workId: string;
    readonly auditId: string;
    readonly from: number;
    readonly to: number;
  }): Promise<void> {
    const chapterStore = requireStore();
    const repos = requireRepos();
    try {
      await repos.tasks.start(input.taskId);
      await repos.tasks.startStep(input.taskId, input.unitKey);
      await chapterStore.finishAuditRun(input.auditId, { status: 'running', issueCount: 0 });
      const outcome = await runAudit({
        workId: input.workId,
        chapterNo: input.to,
        wordCount: 0,
        force: true,
        fromChapter: input.from,
        toChapter: input.to,
        auditRunId: input.auditId,
      });
      await chapterStore.finishAuditRun(input.auditId, {
        status: outcome.ran ? 'completed' : 'skipped',
        issueCount: outcome.issueCount,
        constraintBundleHash: outcome.constraintBundleHash,
        crossChapterRefs: outcome.crossChapterRefs,
        summary: outcome.summary,
        modelName: outcome.modelName,
        costMicro: outcome.costMicro,
        durationMs: outcome.durationMs,
        errorCode: outcome.ran ? null : (outcome.skippedReason ?? null),
      });
      await repos.tasks.complete(input.taskId);
    } catch (error) {
      const message = errorMessage(error);
      await chapterStore
        .finishAuditRun(input.auditId, {
          status: 'failed',
          issueCount: 0,
          errorCode: errorCodeOf(error),
        })
        .catch(() => undefined);
      await failJob(input.taskId, input.unitKey, errorCodeOf(error), message);
    }
  }

  async function getAudit(workId: string, auditId: string): Promise<AuditView> {
    const chapterStore = requireStore();
    const run = await chapterStore.getAuditRun(auditId);
    if (run === null || run.workId !== workId) {
      throw new ApiError(404, 'E_NOT_FOUND', `巡检 ${auditId} 不存在`);
    }
    const issues = await chapterStore.listConsistencyIssues({
      workId,
      auditRunId: auditId,
      limit: 200,
    });
    return {
      audit: {
        id: run.id,
        workId: run.workId,
        taskId: run.taskId,
        status: run.status,
        scope: run.scope,
        fromChapter: run.fromChapter,
        toChapter: run.toChapter,
        issueCount: run.issueCount,
        constraintBundleHash: run.constraintBundleHash,
        crossChapterRefs: run.crossChapterRefs,
        summary: run.summary,
        modelName: run.modelName,
        costMicro: run.costMicro.toString(),
        durationMs: run.durationMs,
        errorCode: run.errorCode,
        createdAt: run.createdAt.toISOString(),
        finishedAt: run.finishedAt === null ? null : run.finishedAt.toISOString(),
      },
      issues: issues.map((issue) => ({
        id: issue.id,
        chapterId: issue.chapterId ?? null,
        versionId: issue.versionId ?? null,
        dimension: issue.dimension,
        severity: issue.severity,
        quote: issue.quote ?? null,
        evidence: issue.evidence,
        status: issue.status,
        detector: issue.detector,
        createdAt: issue.createdAt,
      })),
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

  async function drain(): Promise<void> {
    while (jobs.size > 0) {
      await Promise.allSettled([...jobs]);
    }
  }

  return {
    getPipeline,
    putPipeline,
    getMemoryFile: getMemoryFileView,
    refreshMemoryFile,
    deleteMemoryFile,
    cleanupWorkMemory,
    runMemory,
    runAudit,
    startAudit,
    getAudit,
    listIssues,
    loadConfig,
    drain,
  };
}

export type PipelineRuntime = ReturnType<typeof createPipelineRuntime>;
export type { MemoryFileAdapter };
