/**
 * 章节 / 版本 / 生成 / SSE 运行时（S1-API-02）。
 *
 * 生成链路复用 AI-07 的 generateChapter（上下文→提示词→网关→校验→章边界事务），
 * 本层负责：门禁（出域确认 + L2 已确认）、幂等（EX-15）、任务状态、SSE 帧。
 */
'use strict';

import {
  createFakeGateway,
  generateChapter,
  type ChatGateway,
} from '@novel/ai-engine';
import {
  createAuthoringStore,
  createChapterStore,
  createRepositories,
  type AuthoringStore,
  type ChapterStore,
  type GenerationDetailRecord,
  type PgPool,
  type RepositorySet,
  type TaskSummaryRecord,
} from '@novel/storage';
import { ApiError, notFoundError, validationError } from '../api/errors';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { createGenerationHub, type GenerationHub } from './sse-hub';

const MODEL_WINDOW = 128_000;
const WORD_TARGET = 3000;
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
  readonly hub?: GenerationHub;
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

  startGeneration(chapterId: string, input: { autonomy?: string; idempotencyKey?: string }): Promise<StartGenerationResult>;
  regenerate(chapterId: string): Promise<StartGenerationResult>;
  getGeneration(id: string): Promise<GenerationDetailRecord>;
  listTasks(input: { workId?: string; status?: string; cursor?: string; limit?: number }): Promise<Record<string, unknown>>;
  getTask(id: string): Promise<Record<string, unknown>>;
  controlTask(id: string, action: 'pause' | 'resume' | 'cancel' | 'retry'): Promise<TaskSummaryRecord>;

  drain(): Promise<void>;
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'E_TASK_UNIT_FAILED';
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRetryable(code: string): boolean {
  return ['E_MODEL_TIMEOUT', 'E_MODEL_5XX', 'E_RATE_LIMIT', 'E_STREAM_TRUNCATED'].includes(code);
}

export function createChapterRuntime(options: ChapterRuntimeOptions): ChapterRuntime {
  const { config, logger, pool } = options;
  const store = options.store ?? (pool === null ? null : createChapterStore(pool));
  const authoring =
    options.authoringStore ?? (pool === null ? null : createAuthoringStore(pool));
  const repos: RepositorySet | null = pool === null ? null : createRepositories(pool, { dataDir: config.dataDir });
  const hub = options.hub ?? createGenerationHub();

  const jobs = new Set<Promise<void>>();
  function track(job: Promise<void>): void {
    const guarded = job.catch((error: unknown) => {
      logger.error('章节生成后台任务异常', { err: errorMessageOf(error) });
    });
    jobs.add(guarded);
    void guarded.finally(() => jobs.delete(guarded));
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

  function gatewayForGeneration(): ChatGateway {
    const gateway =
      options.gatewayFactory !== undefined
        ? options.gatewayFactory()
        : config.fakeModel
          ? createFakeGateway([{ text: FAKE_CHAPTER_TEXT }])
          : null;
    if (gateway === null) {
      throw new ApiError(409, 'E_KEY_MISSING', '未配置可用对话模型，无法生成章节', {
        actionUrl: '/settings/models',
      });
    }
    return gateway;
  }

  async function buildGenerationInput(chapterId: string): Promise<{
    chapter: Record<string, unknown>;
    workId: string;
    chapterNo: number;
    context: Parameters<typeof generateChapter>[1]['context'];
    prompt: Parameters<typeof generateChapter>[1]['prompt'];
    ruleContext: Parameters<typeof generateChapter>[1]['ruleContext'];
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
          tokens: 80,
        });
      }
      for (const rule of bible.world) {
        bibleItems.push({
          id: `world-${rule.id}`,
          content: `世界规则 ${rule.name}：${rule.rule ?? ''}；禁忌：${rule.taboo ?? ''}`,
          tokens: 60,
        });
      }
    }
    if (bibleItems.length === 0) {
      bibleItems.push({ id: 'bible-empty', content: '（暂无设定圣经，按章纲自由创作）', tokens: 20 });
    }

    const context: Parameters<typeof generateChapter>[1]['context'] = {
      modelWindow: MODEL_WINDOW,
      bible: bibleItems,
      outline: [{ id: `outline-${String(chapter.chapterNo)}`, content: outlineText, tokens: 160 }],
      summaryDetail: [],
      recall: [],
      reference: [],
      samples: [],
      promptCore: [],
      sourceIds: { bible: bible?.id ?? 'none', outline: l2.id },
    };

    const prompt: Parameters<typeof generateChapter>[1]['prompt'] = {
      taskKind: 'chapter_draft',
      layers: {
        L1: {
          versionId: 'builtin-l1',
          content: '你是小说主笔，只写当前章节；保持人物、时间线与世界观一致。',
        },
        L2: {
          versionId: 'builtin-l2',
          content: '文风：短句为主，少用套话与总结句；对话推进情节。',
        },
        L5: {
          versionId: 'builtin-l5',
          content: '负面清单：避免“总之”“综上所述”“命运的车轮”“不禁感叹”等套话。',
        },
        L4: {
          versionId: 'builtin-l4',
          content: `任务：写第 ${String(chapter.chapterNo)} 章《${chapter.title ?? ''}》，目标 ${String(WORD_TARGET)} 字。\n章纲：${outlineText}`,
        },
      },
      vars: { chapterNo: chapter.chapterNo, wordTarget: WORD_TARGET },
      budget: { window: MODEL_WINDOW, reservedTokens: 10_000 },
    };

    const ruleContext: Parameters<typeof generateChapter>[1]['ruleContext'] = {
      chapterNo: chapter.chapterNo,
      characterFacts: [],
      timelineConstraints: [],
      foreshadows: [],
      outlineEvents: [],
    };

    return { chapter: detail as unknown as Record<string, unknown>, workId: chapter.workId, chapterNo: chapter.chapterNo, context, prompt, ruleContext };
  }

  async function runGeneration(params: {
    generationId: string;
    taskId: string;
    unitKey: string;
    chapterId: string;
    workId: string;
    gateway: ChatGateway;
  }): Promise<void> {
    const chapterStore = requireStore();
    const repository = requireRepos();
    let metaPublished = false;
    try {
      await repository.tasks.start(params.taskId);
      await repository.tasks.startStep(params.taskId, params.unitKey);
      await chapterStore.markGenerationRunning(params.generationId);

      const prepared = await buildGenerationInput(params.chapterId);
      const result = await generateChapter(repository, {
        workId: params.workId,
        chapterId: params.chapterId,
        taskId: params.taskId,
        unitKey: params.unitKey,
        generationId: params.generationId,
        gateway: params.gateway,
        context: prepared.context,
        prompt: prepared.prompt,
        ruleContext: prepared.ruleContext,
        modelId: null,
        mode: 'byok',
        role: 'writer',
        costMicro: 0n,
        onToken: (delta, meta) => {
          hub.publish(params.generationId, 'token', { i: meta.index, text: delta });
        },
        onGenerationReady: async (info) => {
          metaPublished = true;
          await chapterStore.updateGenerationMeta(params.generationId, {
            promptBundleHash: info.promptBundle.bundleHash,
            cachePrefixHash: info.promptBundle.cachePrefixHash,
            contextManifest: info.contextManifest as unknown as Record<string, unknown>,
            promptVersions: null,
            outlineVersion: null,
          });
          hub.publish(params.generationId, 'meta', {
            generationId: params.generationId,
            chapterId: params.chapterId,
            model: params.gateway.model,
            mode: 'byok',
            promptBundleHash: info.promptBundle.bundleHash,
            pipeline: {
              memoryModel: null,
              writerModel: params.gateway.model,
              auditorModel: null,
              memoryMode: 'off',
              constraintBundleHash: null,
              cachePrefixHash: info.promptBundle.cachePrefixHash,
            },
            budget: { limitMicro: '0', usedMicro: '0' },
          });
          hub.publish(params.generationId, 'phase', {
            role: 'writer',
            status: 'started',
            model: params.gateway.model,
            cachePrefixHash: info.promptBundle.cachePrefixHash,
          });
        },
      });

      await chapterStore.updateGenerationUsage(params.generationId, {
        durationMs: result.durationMs,
        ttftMs: null,
        usage: { tokensIn: 0, tokensOut: 0, costMicro: 0n },
      });
      await repository.tasks.complete(params.taskId).catch(() => undefined);

      hub.publish(params.generationId, 'phase', {
        role: 'writer',
        status: 'completed',
        durationMs: result.durationMs,
      });
      hub.publish(params.generationId, 'consistency', {
        open: result.rules.issues.length,
        issues: result.rules.issues.map((issue, index) => ({
          id: `${params.generationId}-c${String(index)}`,
          dimension: issue.dimension,
          severity: issue.severity,
          span: issue.span,
          quote: issue.quote,
          evidence: issue.evidence,
        })),
      });
      hub.publish(params.generationId, 'style', {
        metrics: result.style.metrics,
        hits: result.style.hits.length,
        revision: { available: true, autoReviseOn: false },
      });
      const usage = await chapterStore.getGeneration(params.generationId);
      hub.publish(params.generationId, 'cost', {
        tokensIn: usage?.usage.tokensIn ?? 0,
        tokensOut: usage?.usage.tokensOut ?? 0,
        costMicro: usage?.usage.costMicro ?? '0',
        byRole: { writer: usage?.usage.costMicro ?? '0' },
        cache: { hitTokens: 0, missTokens: usage?.usage.tokensIn ?? 0 },
        cumulativeMicro: usage?.usage.costMicro ?? '0',
        budgetPct: 0,
      });
      hub.publish(params.generationId, 'done', {
        status: 'completed',
        versionId: result.versionId,
        versionNo: result.versionNo,
        words: result.chapter.wordCount,
        durationMs: result.durationMs,
        ttftMs: null,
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
          model: params.gateway.model,
          mode: 'byok',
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
        attempt: 1,
      });
      hub.finish(params.generationId);
    }
  }

  async function startGeneration(
    chapterId: string,
    input: { autonomy?: string; idempotencyKey?: string },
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
      });
    }
    const gateway = gatewayForGeneration();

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
      mode: 'byok',
      dedupeKey,
    });
    hub.ensure(created.generationId);
    if (!created.deduped) {
      track(
        runGeneration({
          generationId: created.generationId,
          taskId: created.taskId,
          unitKey: created.unitKey,
          chapterId,
          workId: chapter.workId,
          gateway,
        }),
      );
    }
    return { generationId: created.generationId, taskId: created.taskId, deduped: created.deduped };
  }

  return {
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
      return requireStore().rollback(chapterId, versionId) as unknown as Record<string, unknown>;
    },

    async adopt(chapterId, versionId) {
      return requireStore().adopt(chapterId, versionId) as unknown as Record<string, unknown>;
    },

    startGeneration,

    async regenerate(chapterId) {
      return startGeneration(chapterId, {});
    },

    async getGeneration(id) {
      const generation = await requireStore().getGeneration(id);
      if (generation === null) throw notFoundError(`生成记录 ${id} 不存在`);
      return generation;
    },

    async listTasks(input) {
      return requireStore().listTasks(input) as unknown as Record<string, unknown>;
    },

    async getTask(id) {
      const detail = await requireStore().getTaskDetail(id);
      if (detail === null) throw notFoundError(`任务 ${id} 不存在`);
      return detail as unknown as Record<string, unknown>;
    },

    async controlTask(id, action) {
      if (!['pause', 'resume', 'cancel', 'retry'].includes(action)) {
        throw validationError('action 必须是 pause/resume/cancel/retry');
      }
      const result = await requireStore().controlTask(id, action);
      return result.task;
    },

    async drain() {
      while (jobs.size > 0) {
        await Promise.allSettled([...jobs]);
      }
    },
  };
}
