/**
 * /api/v1 路由（S1-API-01：接口组 1–24、48、51、52）。
 *
 * 本文件只做 HTTP 形状：解析/校验入参 → 调运行时 → 统一封套。
 * 业务规则（数量上限、状态机、后台任务）在 authoring/runtime.ts。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';

import type { ArchiveInput, BibleEntity, OutlineChapterInput } from '@novel/storage';
import type { ModelSlotSelection } from '@novel/shared-types';
import type { AuthoringRuntime } from '../authoring/runtime';
import {
  limitError,
  notFoundError,
  success,
  toApiError,
  validationError,
} from '../api/errors';
import type { Logger } from '../logger';

export interface ApiRoutesOptions {
  readonly runtime: AuthoringRuntime;
  readonly logger: Logger;
}

function params(request: FastifyRequest): Record<string, string> {
  return request.params as Record<string, string>;
}

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  const body: unknown = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw validationError('请求体必须是 JSON 对象');
  }
  return body as Record<string, unknown>;
}

/** 可选请求体：无 body 时按空对象处理（POST 不带 body = 全部取默认值）。 */
function optionalBodyOf(request: FastifyRequest): Record<string, unknown> {
  const body: unknown = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function queryOf(request: FastifyRequest): Record<string, unknown> {
  return (request.query ?? {}) as Record<string, unknown>;
}

function intQuery(value: unknown, field: string, fallback?: number): number | undefined {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw validationError(`${field} 必须是正整数`);
  return parsed;
}

/**
 * 分页偏移的专用校验：`offset=0` 是第一页，必须合法。
 * 不能复用 `intQuery`——它要求 ≥1，会把前端「从 0 开始翻页」的首请求打成 400。
 */
function offsetQuery(value: unknown, field: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw validationError(`${field} 必须是非负整数`);
  return parsed;
}

function rowVersionOf(body: Record<string, unknown>): number {
  const value = body.row_version ?? body.rowVersion;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw validationError('row_version 必传且必须是非负整数');
  }
  return parsed;
}

function levelOf(value: unknown): 'L0' | 'L1' | 'L2' {
  if (value === 'L0' || value === 'L1' || value === 'L2') return value;
  throw validationError('level 必须是 L0/L1/L2');
}

function chapterInputs(value: unknown): readonly OutlineChapterInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw validationError('chapters 必须是数组');
  return value.map((item, index) => {
    if (typeof item !== 'object' || item === null) {
      throw validationError(`chapters[${String(index)}] 必须是对象`);
    }
    const chapter = item as Record<string, unknown>;
    const chapterNo = Number(chapter.chapterNo);
    if (!Number.isInteger(chapterNo) || chapterNo < 1) {
      throw validationError(`chapters[${String(index)}].chapterNo 必须是正整数`);
    }
    return {
      chapterNo,
      ...(typeof chapter.title === 'string' ? { title: chapter.title } : {}),
      ...(chapter.events === undefined ? {} : { events: chapter.events }),
      ...(typeof chapter.hook === 'string' ? { hook: chapter.hook } : {}),
      // 批次 3.1/3.2：章功能与信息增量以前被白名单丢掉，导致「生成时有、落库后没了」
      ...(typeof chapter.infoGain === 'string' ? { infoGain: chapter.infoGain } : {}),
      ...(typeof chapter.function === 'string' ? { function: chapter.function } : {}),
      ...(typeof chapter.wordTarget === 'number' && Number.isFinite(chapter.wordTarget)
        ? { wordTarget: chapter.wordTarget }
        : {}),
    };
  });
}

function archiveInputOf(body: Record<string, unknown>): ArchiveInput {
  const characters = body.characters;
  const relations = body.relations;
  const world = body.world;
  const styleRaw = body.style;
  const style =
    styleRaw === undefined || styleRaw === null || typeof styleRaw !== 'object' || Array.isArray(styleRaw)
      ? styleRaw === undefined
        ? undefined
        : null
      : (() => {
          const row = styleRaw as Record<string, unknown>;
          const numberOrNull = (value: unknown): number | null =>
            typeof value === 'number' && Number.isFinite(value) ? value : null;
          return {
            avgSentenceLen: numberOrNull(row.avgSentenceLen),
            sentenceCv: numberOrNull(row.sentenceCv),
            dialogueRatio: numberOrNull(row.dialogueRatio),
            metaphorDensity: numberOrNull(row.metaphorDensity),
            idiomDensity: numberOrNull(row.idiomDensity),
            pov: typeof row.pov === 'string' ? row.pov : null,
            paragraphRhythm: typeof row.paragraphRhythm === 'string' ? row.paragraphRhythm : null,
            features: row.features ?? null,
            samples: row.samples ?? null,
          };
        })();
  return {
    ...(body.source_kind === 'own_manuscript' ? { sourceKind: 'own_manuscript' as const } : {}),
    ...(body.plot === undefined ? {} : { plotSummary: typeof body.plot === 'string' ? body.plot : null }),
    ...(characters === undefined
      ? {}
      : {
          characters: (Array.isArray(characters) ? characters : []).map((item) => {
            const row = (item ?? {}) as Record<string, unknown>;
            return {
              name: String(row.name ?? ''),
              aliases: row.aliases ?? null,
              role: typeof row.role === 'string' ? row.role : null,
              identity: typeof row.identity === 'string' ? row.identity : null,
              traits: typeof row.traits === 'string' ? row.traits : null,
              speech: typeof row.speech === 'string' ? row.speech : null,
              firstChapterNo: typeof row.firstChapterNo === 'number' ? row.firstChapterNo : null,
              confidence: typeof row.confidence === 'number' ? row.confidence : null,
              evidence: row.evidence ?? null,
            };
          }),
        }),
    ...(relations === undefined
      ? {}
      : {
          relations: (Array.isArray(relations) ? relations : []).map((item) => {
            const row = (item ?? {}) as Record<string, unknown>;
            return {
              fromName: String(row.fromName ?? ''),
              relation: String(row.relation ?? ''),
              toName: String(row.toName ?? ''),
              confidence: typeof row.confidence === 'number' ? row.confidence : null,
              evidence: row.evidence ?? null,
            };
          }),
        }),
    ...(world === undefined
      ? {}
      : {
          world: (Array.isArray(world) ? world : []).map((item) => {
            const row = (item ?? {}) as Record<string, unknown>;
            return {
              name: String(row.name ?? ''),
              rule: typeof row.rule === 'string' ? row.rule : null,
              taboo: typeof row.taboo === 'string' ? row.taboo : null,
              evidence: row.evidence ?? null,
            };
          }),
        }),
    ...(style === undefined ? {} : { style }),
  };
}

function send<T>(reply: FastifyReply, request: FastifyRequest, data: T, status = 200): FastifyReply {
  return reply.status(status).send(success(data, request.id));
}

/** 注册 /api/v1（由 app.ts 以 prefix 注册）。 */
export async function apiRoutes(app: FastifyInstance, options: ApiRoutesOptions): Promise<void> {
  const { runtime, logger } = options;

  app.setErrorHandler((error: unknown, request, reply) => {
    const mapped = toApiError(error);
    if (mapped.status >= 500) {
      logger.error('API 请求失败', {
        reqId: request.id,
        method: request.method,
        url: request.url,
        code: mapped.body.code,
        err: (error as Error)?.message,
      });
    }
    return reply.status(mapped.status).send({ ...mapped.body, requestId: request.id });
  });

  await app.register(multipart, {
    limits: { fileSize: 200 * 1024 * 1024, files: 1, fields: 8 },
  });

  // ── 作品（#1–#6） ──────────────────────────────────────────────────────
  app.get('/works', async (request, reply) => {
    const query = queryOf(request);
    const result = await runtime.listWorks({
      ...(typeof query.status === 'string' ? { status: query.status } : {}),
      ...(typeof query.q === 'string' ? { q: query.q } : {}),
      includeArchived: query.includeArchived === 'true' || query.includeArchived === '1',
      ...(typeof query.cursor === 'string' ? { cursor: query.cursor } : {}),
      ...(intQuery(query.limit, 'limit') === undefined ? {} : { limit: Number(query.limit) }),
    });
    return send(reply, request, result);
  });

  app.post('/works', async (request, reply) => {
    const body = bodyOf(request);
    const title = typeof body.title === 'string' ? body.title : '';
    const targetLength =
      body.target_length === undefined && body.targetLength === undefined
        ? undefined
        : Number(body.target_length ?? body.targetLength);
    if (targetLength !== undefined && (!Number.isInteger(targetLength) || targetLength <= 0)) {
      throw validationError('target_length 必须是正整数');
    }
    const created = await runtime.createWork({
      title,
      ...(typeof body.genre === 'string' ? { genre: body.genre } : {}),
      ...(targetLength === undefined ? {} : { targetLength }),
    });
    return send(reply, request, created, 201);
  });

  app.get('/works/:id', async (request, reply) => {
    return send(reply, request, await runtime.getWork(params(request).id ?? ''));
  });

  app.patch('/works/:id', async (request, reply) => {
    const body = bodyOf(request);
    const rowVersion = rowVersionOf(body);
    const patch: Record<string, unknown> = {};
    // status 不在白名单里：作品状态只能由状态机（archive/restore/complete/reopen/确认档案/确认章纲）改
    for (const key of ['title', 'genre', 'targetLength', 'pov'] as const) {
      const snake = key === 'targetLength' ? 'target_length' : key;
      if (body[key] !== undefined) patch[key] = body[key];
      else if (body[snake] !== undefined) patch[key] = body[snake];
    }
    return send(reply, request, await runtime.updateWork(params(request).id ?? '', rowVersion, patch));
  });

  for (const [action, archived] of [['archive', true], ['restore', false]] as const) {
    app.post(`/works/:id/${action}`, async (request, reply) => {
      return send(reply, request, await runtime.archiveWork(params(request).id ?? '', archived));
    });
  }

  // PRD §9.2 的两个用户动作：标记完成 / 重新打开。归档与恢复同样只走状态机，
  // 作品状态没有「客户端直接 PATCH」这条路了（见下面 updateWork 的字段白名单）。
  for (const [action, run] of [
    ['complete', runtime.completeWork],
    ['reopen', runtime.reopenWork],
  ] as const) {
    app.post(`/works/:id/${action}`, async (request, reply) => {
      return send(reply, request, await run(params(request).id ?? ''));
    });
  }

  app.post('/archives/:id/confirm', async (request, reply) => {
    const body = bodyOf(request);
    const confirmed = body.confirmed === undefined ? true : Boolean(body.confirmed);
    return send(reply, request, await runtime.confirmArchive(params(request).id ?? '', confirmed));
  });

  app.delete('/works/:id', async (request, reply) => {
    const body = bodyOf(request);
    const rowVersion = rowVersionOf(body);
    return send(reply, request, await runtime.deleteWork(params(request).id ?? '', body.confirm, rowVersion));
  });

  app.get('/works/:id/settings', async (request, reply) => {
    return send(reply, request, await runtime.getWorkSettings(params(request).id ?? ''));
  });

  app.patch('/works/:id/settings', async (request, reply) => {
    const body = bodyOf(request);
    const mapped: Record<string, unknown> = {};
    const keys = {
      refCount: 'ref_count',
      imitationStrength: 'imitation_strength',
      autonomyMode: 'autonomy_mode',
      autoRevise: 'auto_revise',
      embeddingMode: 'embedding_mode',
      researchEnabled: 'research_enabled',
      // 风格预设 / 生成档位 / 实验开关（2026-11-11 实测翻车：这张表漏了 stylePreset，
      // UI 保存请求 200 但预设字段被静默丢弃，作品库「未配文风」永远不消失——
      // 之前的集成测试只测 runtime 层，路由层这层映射没有任何用例覆盖）。
      stylePreset: 'style_preset',
      beatMode: 'beat_mode',
      experiments: 'experiments',
    } as const;
    for (const [camel, snake] of Object.entries(keys)) {
      // null 必须能通过（stylePreset: null = 清掉预设）：?? 会把 null 吃成 snake 侧的
      // undefined，导致「不使用预设」这个合法操作也被丢弃，所以先判 !== undefined。
      const value = body[camel] !== undefined ? body[camel] : body[snake];
      if (value !== undefined) mapped[camel] = value;
    }
    return send(reply, request, await runtime.updateWorkSettings(params(request).id ?? '', mapped));
  });

  app.post('/works/:id/clarify', async (request, reply) => {
    const body = bodyOf(request);
    if (!Array.isArray(body.messages)) throw validationError('messages 必须是数组');
    const messages = body.messages.map((item, index) => {
      if (typeof item !== 'object' || item === null) {
        throw validationError(`messages[${String(index)}] 必须是对象`);
      }
      const row = item as Record<string, unknown>;
      if (row.role !== 'user' && row.role !== 'assistant') {
        throw validationError(`messages[${String(index)}].role 必须是 user/assistant`);
      }
      if (typeof row.content !== 'string' || row.content.trim() === '') {
        throw validationError(`messages[${String(index)}].content 不能为空`);
      }
      return { role: row.role as 'user' | 'assistant', content: row.content };
    });
    return send(reply, request, await runtime.clarify(params(request).id ?? '', messages));
  });

  // ── 参考书（#9–#13） ───────────────────────────────────────────────────
  app.get('/works/:id/refs', async (request, reply) => {
    return send(reply, request, await runtime.listRefs(params(request).id ?? ''));
  });

  app.post('/works/:id/refs', async (request, reply) => {
    const workId = params(request).id ?? '';
    const query = queryOf(request);
    let file;
    try {
      file = await request.file();
    } catch (error) {
      const err = error as { code?: string; message?: string };
      if (err.code === 'FST_REQ_FILE_TOO_LARGE') {
        throw limitError('单本文件上限 200MB');
      }
      throw error;
    }
    if (file === undefined) throw validationError('缺少 multipart 文件字段');
    if (file.fieldname !== 'file') throw validationError('文件字段名必须是 file');
    const tempPath = join(tmpdir(), `novel-upload-${randomUUID()}${extname(file.filename)}`);
    try {
      const buffer = await file.toBuffer();
      await writeFile(tempPath, buffer);
      const titleField = file.fields.title;
      const title =
        typeof titleField === 'object' && titleField !== null && 'value' in titleField
          ? String((titleField as { value: unknown }).value)
          : typeof query.title === 'string'
            ? query.title
            : undefined;
      const created = await runtime.createRef({
        workId,
        filePath: tempPath,
        fileName: file.filename,
        sizeBytes: buffer.byteLength,
        ...(title === undefined || title === '' ? {} : { title }),
      });
      return send(reply, request, created, 201);
    } finally {
      await unlink(tempPath).catch(() => undefined);
    }
  });

  // 素材池：全库共享的书。导入一次后，任何作品都能挂上来（不重传、不重解析）。
  app.get('/works/:id/ref-library', async (request, reply) => {
    const query = queryOf(request);
    const limit = intQuery(query.limit, 'limit');
    const offset = offsetQuery(query.offset, 'offset');
    return send(
      reply,
      request,
      await runtime.listRefLibrary(params(request).id ?? '', {
        ...(typeof query.q === 'string' ? { q: query.q } : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      }),
    );
  });

  app.post('/works/:id/refs/attach', async (request, reply) => {
    const body = bodyOf(request);
    const refId = typeof body.ref_id === 'string' ? body.ref_id.trim() : '';
    if (refId === '') throw validationError('ref_id 不能为空');
    return send(reply, request, await runtime.attachRef(params(request).id ?? '', refId), 201);
  });

  // 只摘挂载、不删库中书（DELETE /refs/:refId 会在最后一份挂载时连带删书与文件）
  app.post('/works/:id/refs/:refId/detach', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.detachRef(params(request).id ?? '', params(request).refId ?? ''),
    );
  });

  // 参考书推荐（新建向导第 2 步）：query 必填，genre/limit 可选。
  // 路由是静态段 'recommend'，find-my-way 静态优先于 :refId，不会吃掉 detach/parse。
  app.post('/works/:id/refs/recommend', async (request, reply) => {
    const body = optionalBodyOf(request);
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (query === '') throw validationError('query（创作想法）不能为空');
    const genre = typeof body.genre === 'string' && body.genre.trim() !== '' ? body.genre.trim() : undefined;
    let limit: number | undefined;
    if (body.limit !== undefined && body.limit !== null) {
      const parsed = Number(body.limit);
      if (!Number.isInteger(parsed) || parsed < 1) throw validationError('limit 必须是正整数');
      limit = parsed;
    }
    return send(
      reply,
      request,
      await runtime.recommendRefs(params(request).id ?? '', {
        query,
        ...(genre === undefined ? {} : { genre }),
        ...(limit === undefined ? {} : { limit }),
      }),
    );
  });

  // 画像建设进度（轮询用）：不触发嵌入，不返回书名与正文。
  app.get('/refs/profile-status', async (request, reply) => {
    return send(reply, request, await runtime.getRefProfileStatus());
  });

  app.post('/works/:id/refs/:refId/parse', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.startRefParse(params(request).id ?? '', params(request).refId ?? ''),
      202,
    );
  });

  // 续写：进度与三本账的现状（梗概覆盖率 / 账本游标 / 待确认线索数）
  app.get('/works/:id/sequel', async (request, reply) => {
    return send(reply, request, await runtime.getSequelProgress(params(request).id ?? ''));
  });
  /**
   * 续写分析（异步）。`summaryBudget` 是本次最多补多少章梗概——一本 200 章的书
   * 按本机实测要跑几十分钟，必须能分轮跑，也要能在界面上写清"这轮只处理 40 章"。
   */
  app.post('/works/:id/sequel/analyze', async (request, reply) => {
    const body = optionalBodyOf(request);
    const budget = body.summaryBudget;
    if (budget !== undefined && (!Number.isInteger(Number(budget)) || Number(budget) < 1)) {
      throw validationError('summaryBudget 必须是正整数');
    }
    return send(
      reply,
      request,
      await runtime.startSequelAnalyze(params(request).id ?? '', {
        ...(budget === undefined ? {} : { summaryBudget: Number(budget) }),
      }),
      202,
    );
  });

  /**
   * 确认续写抽出来的线索草稿：一个请求只产一个圣经版本。
   * 不给 `ids` = 确认全部未确认草稿（作者扫完一遍想整批认下来的常见动作）。
   */
  app.post('/works/:id/sequel/threads/confirm', async (request, reply) => {
    const body = optionalBodyOf(request);
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : undefined;
    return send(
      reply,
      request,
      await runtime.confirmSequelThreads(params(request).id ?? '', ids),
    );
  });

  // 仿写：方案现状（最近一批 + 生效那一份 + 真实参与集合与截断原因）
  app.get('/works/:id/fusion-plans', async (request, reply) => {    return send(reply, request, await runtime.getFusionPlans(params(request).id ?? ''));
  });

  // 文风仪表盘（P0-1 / P1-4 / P1-5）：四套文风旋钮的聚合态 + 冲突/兜底告警
  app.get('/works/:id/style-dashboard', async (request, reply) => {
    return send(reply, request, await runtime.resolveStyleDashboard(params(request).id ?? ''));
  });

  /** 一次生成三份融合方案（异步）。`refIds` 不给 = 用当前参与集合。 */
  app.post('/works/:id/fusion-plans', async (request, reply) => {
    const body = optionalBodyOf(request);
    const refIds = Array.isArray(body.refIds)
      ? body.refIds.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : undefined;
    return send(
      reply,
      request,
      await runtime.startFusionPlans(params(request).id ?? '', {
        ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
        ...(refIds === undefined ? {} : { refIds }),
      }),
      202,
    );
  });

  app.post('/fusion-plans/:id/adopt', async (request, reply) => {
    const body = bodyOf(request);
    const ordinal = Number(body.ordinal);
    if (!Number.isInteger(ordinal) || ordinal < 1) throw validationError('ordinal 必须是正整数');
    return send(reply, request, await runtime.adoptFusionPlan(params(request).id ?? '', ordinal), 201);
  });

  app.post('/fusion-plans/:id/discard', async (request, reply) => {
    return send(reply, request, await runtime.discardFusionPlan(params(request).id ?? ''));
  });

  // 全库素材池（不带作品上下文）：一部作品都还没有时也要能看清有多少本、都是哪些。
  app.get('/refs', async (request, reply) => {
    const query = queryOf(request);
    const limit = intQuery(query.limit, 'limit');
    const offset = offsetQuery(query.offset, 'offset');
    return send(
      reply,
      request,
      await runtime.listRefPool({
        ...(typeof query.q === 'string' ? { q: query.q } : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      }),
    );
  });

  app.get('/refs/:id/chapters', async (request, reply) => {
    const query = queryOf(request);
    return send(
      reply,
      request,
      await runtime.listRefChapters(params(request).id ?? '', {
        ...(typeof query.cursor === 'string' ? { cursor: query.cursor } : {}),
        ...(intQuery(query.limit, 'limit') === undefined ? {} : { limit: Number(query.limit) }),
      }),
    );
  });

  app.patch('/works/:id/refs/:refId', async (request, reply) => {
    const body = bodyOf(request);
    if (typeof body.participate !== 'boolean') throw validationError('participate 必须是布尔');
    return send(
      reply,
      request,
      await runtime.setRefParticipate(
        params(request).id ?? '',
        params(request).refId ?? '',
        body.participate,
      ),
    );
  });

  app.delete('/works/:id/refs/:refId', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.deleteRef(params(request).id ?? '', params(request).refId ?? ''),
    );
  });

  // ── 档案（#14–#16） ────────────────────────────────────────────────────
  app.post('/works/:id/archives', async (request, reply) => {
    const body = optionalBodyOf(request);
    // `source=own`：从本作品章节抽（body 同时接受 source_kind=own_manuscript，与档案字段同名）
    const source =
      body.source === 'own' || body.source_kind === 'own_manuscript' ? 'own' : 'reference';
    // `mode=quick`：抽样快速建档（只读画像原料，每本书一次调用）。与逐章抽取共用入口，
    // 因为对作者来说都是「给我弄一份档案」，只是快慢与颗粒度不同。
    if (body.mode === 'quick') {
      if (source === 'own') {
        // 自有正文没有画像原料（画像是按参考书建的）：只能走逐章抽取
        throw validationError('抽样建档只支持参考书；自有正文请用逐章抽取');
      }
      return send(
        reply,
        request,
        await runtime.startQuickArchiveExtraction(params(request).id ?? ''),
        202,
      );
    }
    const resumeRunId =
      typeof body.resume_run_id === 'string' && body.resume_run_id.trim() !== ''
        ? body.resume_run_id
        : undefined;
    // C6 增量：`incremental=true` 时只抽新增章与改动 >20% 的章（仅 own 来源生效）
    const incremental = body.incremental === true;
    return send(
      reply,
      request,
      await runtime.startArchiveExtraction(params(request).id ?? '', {
        source,
        ...(resumeRunId === undefined ? {} : { resumeRunId }),
        ...(incremental ? { incremental: true } : {}),
      }),
      202,
    );
  });

  app.get('/works/:id/archives', async (request, reply) => {
    return send(reply, request, await runtime.listArchives(params(request).id ?? ''));
  });

  app.get('/works/:id/archives/latest', async (request, reply) => {
    const query = queryOf(request);
    const refId = typeof query.ref_id === 'string' && query.ref_id !== '' ? query.ref_id : undefined;
    const id = params(request).id ?? '';
    // `source=own`：取自有稿件档案（ref_id=NULL 的全局最新可能是参考书档案）
    if (query.source === 'own') {
      return send(reply, request, await runtime.getLatestOwnArchive(id));
    }
    return send(
      reply,
      request,
      refId === undefined ? await runtime.getLatestArchive(id) : await runtime.getLatestArchive(id, refId),
    );
  });

  // ── 抽取运行 / 实体提案（S1-AI-04） ────────────────────────────────────
  app.get('/works/:id/archive-extractions/latest', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.getLatestArchiveExtraction(params(request).id ?? ''),
    );
  });

  app.get('/works/:id/archive-extractions/:runId', async (request, reply) => {
    return send(reply, request, await runtime.getExtractionRun(params(request).runId ?? ''));
  });

  app.get('/works/:id/entity-proposals', async (request, reply) => {
    return send(reply, request, await runtime.listEntityProposals(params(request).id ?? ''));
  });

  for (const decision of ['approve', 'reject'] as const) {
    app.post(`/entity-proposals/:id/${decision}`, async (request, reply) => {
      const body = request.body === undefined ? {} : bodyOf(request);
      const patch =
        typeof body.patch === 'object' && body.patch !== null && !Array.isArray(body.patch)
          ? (body.patch as Record<string, unknown>)
          : {};
      return send(
        reply,
        request,
        await runtime.decideEntityProposal(params(request).id ?? '', decision, patch),
      );
    });
  }

  // 批量裁决：批准 N 条只产一个圣经版本。逐条走上面那条路径会克隆 N 份全量圣经
  // （四张子表各抄一遍），168 条待确认就是 168 版——版本历史被审批灌满，作者没法回退。
  app.post('/entity-proposals/decide-batch', async (request, reply) => {
    const body = bodyOf(request);
    const decision = body.decision === 'approve' || body.decision === 'reject' ? body.decision : null;
    if (decision === null) throw validationError('decision 必须是 approve/reject');
    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      throw validationError('ids 必须是非空数组');
    }
    if (body.ids.length > 500 || body.ids.some((id) => typeof id !== 'string' || id.trim() === '')) {
      throw validationError('ids 只能是不重复的提案 id，单次最多 500 条');
    }
    return send(
      reply,
      request,
      await runtime.decideEntityProposals(body.ids as readonly string[], decision),
    );
  });

  app.post('/works/:id/archives/:archiveId/versions', async (request, reply) => {
    const body = bodyOf(request);
    const rowVersion = rowVersionOf(body);
    const archiveInput = archiveInputOf(body);
    return send(
      reply,
      request,
      await runtime.saveArchiveVersion(
        params(request).id ?? '',
        params(request).archiveId ?? '',
        rowVersion,
        archiveInput,
      ),
      201,
    );
  });

  // ── 设定圣经（#17–#18） ────────────────────────────────────────────────
  app.get('/works/:id/bible', async (request, reply) => {
    return send(reply, request, await runtime.getBible(params(request).id ?? ''));
  });

  app.patch('/works/:id/bible/:entity/:entityId', async (request, reply) => {
    const entity = params(request).entity as BibleEntity;
    const body = bodyOf(request);
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (key !== 'row_version' && key !== 'rowVersion') patch[key] = value;
    }
    return send(
      reply,
      request,
      await runtime.updateBibleEntity(
        params(request).id ?? '',
        entity,
        params(request).entityId ?? '',
        patch,
      ),
    );
  });

  // 新增圣经条目（如新埋一条伏笔）：同样复制出新版本，旧 id 失效。
  app.post('/works/:id/bible/:entity', async (request, reply) => {
    const entity = params(request).entity as BibleEntity;
    return send(
      reply,
      request,
      await runtime.createBibleEntity(params(request).id ?? '', entity, bodyOf(request)),
      201,
    );
  });

  // 删除圣经条目：复制出新版本时跳过该行。
  app.delete('/works/:id/bible/:entity/:entityId', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.deleteBibleEntity(
        params(request).id ?? '',
        params(request).entity as BibleEntity,
        params(request).entityId ?? '',
      ),
    );
  });

  // ── 大纲（#20–#24） ────────────────────────────────────────────────────
  app.get('/works/:id/outlines', async (request, reply) => {
    const query = queryOf(request);
    const level =
      query.level === undefined || query.level === ''
        ? undefined
        : levelOf(query.level);
    return send(reply, request, await runtime.listOutlines(params(request).id ?? '', level));
  });

  app.post('/works/:id/outlines', async (request, reply) => {
    const body = bodyOf(request);
    const level = levelOf(body.level);
    const payload =
      typeof body.payload === 'object' && body.payload !== null && !Array.isArray(body.payload)
        ? (body.payload as Record<string, unknown>)
        : undefined;
    const chapters = chapterInputs(body.chapters);
    const result = await runtime.createOutline(params(request).id ?? '', {
      level,
      ...(typeof body.baseOn === 'string' ? { baseOn: body.baseOn } : {}),
      ...(payload === undefined ? {} : { payload }),
      ...(chapters === undefined ? {} : { chapters }),
    });
    return send(reply, request, result, result.taskId === null ? 201 : 202);
  });

  app.get('/outlines/:id', async (request, reply) => {
    const query = queryOf(request);
    return send(
      reply,
      request,
      await runtime.getOutline(params(request).id ?? '', {
        ...(typeof query.chapterCursor === 'string' ? { chapterCursor: query.chapterCursor } : {}),
        ...(intQuery(query.chapterLimit, 'chapterLimit') === undefined
          ? {}
          : { chapterLimit: Number(query.chapterLimit) }),
      }),
    );
  });

  app.patch('/outlines/:id', async (request, reply) => {
    const body = bodyOf(request);
    const payload =
      typeof body.payload === 'object' && body.payload !== null && !Array.isArray(body.payload)
        ? (body.payload as Record<string, unknown>)
        : undefined;
    const chapters = chapterInputs(body.chapters);
    return send(
      reply,
      request,
      await runtime.updateOutline(params(request).id ?? '', {
        ...(payload === undefined ? {} : { payload }),
        ...(chapters === undefined ? {} : { chapters }),
      }),
    );
  });

  app.post('/outlines/:id/confirm', async (request, reply) => {
    // 确认 L2 的后果（级联标脏 + 补齐章节 + 状态推进）现在全在 runtime 里，
    // 路由只负责转发——原来「建章」写在这一层，换个入口（脚本/桌面）调用就悄悄不生效。
    return send(reply, request, await runtime.confirmOutline(params(request).id ?? ''));
  });

  // 历史作品或改纲后补齐：按当前生效的 L2 章纲把缺失的章节建出来，幂等。
  app.post('/works/:id/chapters/materialize', async (request, reply) => {
    return send(reply, request, await runtime.materializeChapters(params(request).id ?? ''));
  });

  // 章纲补缺：L2 缺号区间按全书大纲补齐（只插缺失章号），完成后自动物化成章节。
  // adjustNeighbors=true 时允许同时微调缺口前后各 1 章（只限还没正文的章，走新版本 + 级联）。
  app.post('/works/:id/outlines/fill-gaps', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.fillOutlineGaps(params(request).id ?? '', {
        adjustNeighbors: body.adjustNeighbors === true,
      }),
      202,
    );
  });

  app.post('/outlines/:id/regenerate', async (request, reply) => {
    return send(reply, request, await runtime.regenerateOutline(params(request).id ?? ''), 202);
  });

  // ── 大纲候选（参考书 + 用户提示词 → N 份候选 → 采用一份） ──────────────
  app.post('/works/:id/outline-candidates', async (request, reply) => {
    const body = bodyOf(request);
    const level =
      body.level === 'L0' || body.level === 'L1' || body.level === 'L2' ? body.level : undefined;
    const refIds = Array.isArray(body.refIds)
      ? body.refIds.filter((item): item is string => typeof item === 'string')
      : Array.isArray(body.ref_ids)
        ? body.ref_ids.filter((item): item is string => typeof item === 'string')
        : undefined;
    const result = await runtime.startOutlineCandidates(params(request).id ?? '', {
      ...(level === undefined ? {} : { level }),
      ...(typeof body.count === 'number' ? { count: body.count } : {}),
      ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
      ...(refIds === undefined ? {} : { refIds }),
      ...(typeof body.baseOn === 'string' || body.baseOn === null ? { baseOn: body.baseOn } : {}),
    });
    return send(reply, request, result, 202);
  });

  app.get('/works/:id/outline-candidates', async (request, reply) => {
    const query = queryOf(request);
    const level =
      query.level === 'L0' || query.level === 'L1' || query.level === 'L2' ? query.level : undefined;
    const batchId =
      typeof query.batchId === 'string'
        ? query.batchId
        : typeof query.batch_id === 'string'
          ? query.batch_id
          : undefined;
    return send(
      reply,
      request,
      await runtime.listOutlineCandidates(params(request).id ?? '', {
        ...(level === undefined ? {} : { level }),
        ...(batchId === undefined ? {} : { batchId }),
      }),
    );
  });

  app.post('/outline-candidate-batches/:id/select', async (request, reply) => {
    const body = bodyOf(request);
    const ordinal = Number(body.ordinal);
    if (!Number.isInteger(ordinal) || ordinal <= 0) throw validationError('ordinal 必须是正整数');
    return send(
      reply,
      request,
      await runtime.selectOutlineCandidate(params(request).id ?? '', ordinal),
    );
  });

  app.post('/outline-candidate-batches/:id/discard', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.discardOutlineCandidate(params(request).id ?? ''),
    );
  });

  // ── 大纲查资料（FR-24 / ADR-25；#77–#80） ──────────────────────────────
  app.post('/works/:id/research', async (request, reply) => {
    const body = optionalBodyOf(request);
    const queries = Array.isArray(body.queries)
      ? body.queries.filter((item): item is string => typeof item === 'string')
      : [];
    const result = await runtime.startResearch(params(request).id ?? '', {
      queries,
      ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}),
    });
    return send(reply, request, result, 202);
  });

  app.get('/works/:id/research', async (request, reply) => {
    return send(reply, request, await runtime.getResearch(params(request).id ?? ''));
  });

  app.post('/research-batches/:id/items-decide', async (request, reply) => {
    const body = bodyOf(request);
    if (!Array.isArray(body.decisions) || body.decisions.length === 0) {
      throw validationError('decisions 必须是非空数组');
    }
    const decisions = body.decisions.map((entry) => {
      const row = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
      const idx = Number(row.idx);
      if (!Number.isInteger(idx) || idx < 0 || typeof row.kept !== 'boolean') {
        throw validationError('decisions 每项必须是 {idx: 非负整数, kept: 布尔值}');
      }
      return { idx, kept: row.kept };
    });
    return send(reply, request, await runtime.decideResearchItems(params(request).id ?? '', decisions));
  });

  app.post('/research-batches/:id/adopt', async (request, reply) => {
    return send(reply, request, await runtime.adoptResearch(params(request).id ?? ''));
  });

  // ── 大纲核实（FR-24.1 二期；#81–#83）+ 建议查询（#84） ─────────────────
  app.post('/works/:id/research-verification', async (request, reply) => {
    return send(reply, request, await runtime.startVerification(params(request).id ?? ''), 202);
  });

  app.get('/works/:id/research-verification', async (request, reply) => {
    return send(reply, request, await runtime.getVerification(params(request).id ?? ''));
  });

  app.post('/research-verifications/:id/findings-decide', async (request, reply) => {
    const body = bodyOf(request);
    if (!Array.isArray(body.decisions) || body.decisions.length === 0) {
      throw validationError('decisions 必须是非空数组');
    }
    const decisions = body.decisions.map((entry) => {
      const row = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
      return { assertionId: String(row.assertionId ?? ''), decision: String(row.decision ?? '') };
    });
    return send(reply, request, await runtime.decideVerificationFindings(params(request).id ?? '', decisions));
  });

  // bible 自动建议查询（二期）：实体名 + 题材词，UI 点选并入手写查询
  app.get('/works/:id/research/suggestions', async (request, reply) => {
    return send(reply, request, await runtime.getResearchSuggestions(params(request).id ?? ''));
  });

  // ── 大纲修订（同层级按建议修改并细化；结果仍是候选，采用后才落草稿） ──────
  app.post('/outlines/:id/refine', async (request, reply) => {
    const body = bodyOf(request);
    const mode =
      body.mode === 'complete' || body.mode === 'revise' || body.mode === 'elaborate'
        ? body.mode
        : undefined;
    const refIds = Array.isArray(body.refIds)
      ? body.refIds.filter((item): item is string => typeof item === 'string')
      : Array.isArray(body.ref_ids)
        ? body.ref_ids.filter((item): item is string => typeof item === 'string')
        : undefined;
    const result = await runtime.startOutlineRefinement(params(request).id ?? '', {
      ...(typeof body.feedback === 'string' ? { feedback: body.feedback } : {}),
      ...(mode === undefined ? {} : { mode }),
      ...(refIds === undefined ? {} : { refIds }),
    });
    return send(reply, request, result, 202);
  });

  app.get('/outlines/:id/refinements', async (request, reply) => {
    return send(reply, request, await runtime.listOutlineRefinements(params(request).id ?? ''));
  });

  // ── 大纲展开（已确认 L0 → L1 / L1 → L2；结果仍是候选） ──────────────────
  app.post('/outlines/:id/expand', async (request, reply) => {
    const body = bodyOf(request);
    const refIds = Array.isArray(body.refIds)
      ? body.refIds.filter((item): item is string => typeof item === 'string')
      : Array.isArray(body.ref_ids)
        ? body.ref_ids.filter((item): item is string => typeof item === 'string')
        : undefined;
    const result = await runtime.startOutlineExpansion(params(request).id ?? '', {
      ...(typeof body.feedback === 'string' ? { feedback: body.feedback } : {}),
      ...(refIds === undefined ? {} : { refIds }),
    });
    return send(reply, request, result, 202);
  });

  app.get('/outlines/:id/expansions', async (request, reply) => {
    return send(reply, request, await runtime.listOutlineExpansions(params(request).id ?? ''));
  });

  // ── 改纲提案（#44 / FR-06.4：提议 → 确认 → 更新后续章纲 → 继续） ────────
  app.get('/works/:id/outline-changes', async (request, reply) => {
    const status = queryOf(request).status;
    return send(
      reply,
      request,
      await runtime.listOutlineChanges(
        params(request).id ?? '',
        typeof status === 'string' ? status : undefined,
      ),
    );
  });

  app.post('/works/:id/outline-changes', async (request, reply) => {
    const body = bodyOf(request);
    const proposedAt = body.proposedAtChapter;
    return send(
      reply,
      request,
      await runtime.createOutlineChange(params(request).id ?? '', {
        ...(proposedAt === undefined || proposedAt === null ? {} : { proposedAtChapter: Number(proposedAt) }),
        original: chapterInputs(body.original) ?? [],
        proposed: chapterInputs(body.proposed) ?? [],
        affectedFromChapter: Number(body.affectedFromChapter),
        affectedToChapter: Number(body.affectedToChapter),
      }),
      201,
    );
  });

  app.post('/outline-changes/:id/decide', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.decideOutlineChange(
        params(request).id ?? '',
        typeof body.decision === 'string' ? body.decision : '',
        chapterInputs(body.applied),
      ),
    );
  });

  // ── 素材（#48） ────────────────────────────────────────────────────────
  app.get('/works/:id/materials', async (request, reply) => {
    const query = queryOf(request);
    const tags =
      typeof query.tags === 'string' && query.tags !== ''
        ? query.tags.split(',').map((tag) => tag.trim()).filter((tag) => tag !== '')
        : undefined;
    return send(
      reply,
      request,
      await runtime.listMaterials({
        workId: params(request).id ?? '',
        ...(typeof query.kind === 'string' ? { kind: query.kind } : {}),
        ...(tags === undefined ? {} : { tags }),
        ...(typeof query.cursor === 'string' ? { cursor: query.cursor } : {}),
        ...(intQuery(query.limit, 'limit') === undefined ? {} : { limit: Number(query.limit) }),
      }),
    );
  });

  app.post('/works/:id/materials', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.createMaterial({ ...body, workId: params(request).id ?? '' }),
      201,
    );
  });

  app.patch('/materials/:id', async (request, reply) => {
    return send(reply, request, await runtime.updateMaterial(params(request).id ?? '', bodyOf(request)));
  });

  app.delete('/materials/:id', async (request, reply) => {
    return send(reply, request, await runtime.deleteMaterial(params(request).id ?? ''));
  });

  // ── 混合检索（#51） ────────────────────────────────────────────────────
  app.get('/search', async (request, reply) => {
    const query = queryOf(request);
    const workId = typeof query.work_id === 'string' ? query.work_id : typeof query.workId === 'string' ? query.workId : '';
    if (workId === '') throw validationError('work_id 必传');
    if (typeof query.q !== 'string' || query.q.trim() === '') throw validationError('q 必传');
    const kinds =
      typeof query.kinds === 'string' && query.kinds !== ''
        ? query.kinds.split(',').map((kind) => kind.trim())
        : undefined;
    const refId = typeof query.ref_id === 'string' && query.ref_id !== '' ? query.ref_id : undefined;
    return send(
      reply,
      request,
      await runtime.search({
        workId,
        q: query.q,
        ...(kinds === undefined ? {} : { kinds }),
        ...(intQuery(query.k, 'k') === undefined ? {} : { k: Number(query.k) }),
        ...(refId === undefined ? {} : { refIds: [refId] }),
      }),
    );
  });

  // ── 设置页辅助（UI-05；Key 只在内存中测试，不落库） ──────────────────
  app.post('/models/test', async (request, reply) => {
    const body = bodyOf(request);
    // 重排也允许探活：`testModel` 早就支持 rerank（两条文档过 /rerank），
    // 但这一层把 kind 卡成 chat/embedding，设置页点了「测试重排」只会拿到 400。
    const kind =
      body.kind === 'embedding'
        ? 'embedding'
        : body.kind === 'chat'
          ? 'chat'
          : body.kind === 'rerank'
            ? 'rerank'
            : null;
    if (kind === null) throw validationError('kind 必须是 chat/embedding/rerank');
    if (typeof body.baseUrl !== 'string' || typeof body.model !== 'string') {
      throw validationError('baseUrl / model 必传');
    }
    // 只有 chat 必须有 Key：嵌入/重排走本机服务（Ollama / TEI）时没有鉴权
    if (typeof body.key !== 'string' && kind === 'chat') {
      throw validationError('chat 必须传 key');
    }
    return send(
      reply,
      request,
      await runtime.testModel({
        kind,
        baseUrl: body.baseUrl,
        model: body.model,
        key: typeof body.key === 'string' ? body.key : '',
        ...(typeof body.provider === 'string' ? { provider: body.provider } : {}),
      }),
    );
  });

  // ── 模型管理（S2-API-01；Key 加密存 KeyVault，响应永不含明文） ──────────
  app.get('/models', async (request, reply) => {
    return send(reply, request, await runtime.listModels());
  });

  app.post('/models', async (request, reply) => {
    return send(reply, request, await runtime.saveModel(bodyOf(request)), 201);
  });

  app.post('/models/:id/test', async (request, reply) => {
    return send(reply, request, await runtime.testModelById(params(request).id ?? ''));
  });

  app.delete('/models/:id', async (request, reply) => {
    return send(reply, request, await runtime.deleteModel(params(request).id ?? ''));
  });

  // ── 任务路由 + 价目表（S2-API-02；FR-14/22） ──────────────────────
  app.get('/models/routes', async (request, reply) => {
    return send(reply, request, await runtime.listModelRoutes());
  });

  app.put('/models/routes', async (request, reply) => {
    return send(reply, request, await runtime.saveModelRoute(bodyOf(request)));
  });

  // ── 五槽“模型编制”（主笔/检察官/记忆/向量/重排） ──────────────────────
  app.get('/model-slots', async (request, reply) => {
    return send(reply, request, await runtime.getModelSlots());
  });

  app.put('/model-slots', async (request, reply) => {
    return send(reply, request, await runtime.saveModelSlots(bodyOf(request) as ModelSlotSelection));
  });

  app.get('/models/prices', async (request, reply) => {
    return send(reply, request, await runtime.listPrices());
  });

  app.put('/models/prices', async (request, reply) => {
    return send(reply, request, await runtime.savePrice(bodyOf(request)));
  });

  // ── 全局设置（#52） ────────────────────────────────────────────────────
  app.get('/settings', async (request, reply) => {
    return send(reply, request, await runtime.getAppSettings());
  });

  app.put('/settings', async (request, reply) => {
    return send(reply, request, await runtime.putAppSettings(bodyOf(request)));
  });

  // 查资料提供商配置（FR-24 设置卡片；安全视图，永不回 Key 明文）
  app.get('/settings/research-providers', async (request, reply) => {
    return send(reply, request, await runtime.getResearchProviders());
  });

  app.put('/settings/research-providers', async (request, reply) => {
    return send(reply, request, await runtime.saveResearchProvider(bodyOf(request)));
  });

  app.post('/settings/research-providers/test', async (request, reply) => {
    return send(reply, request, await runtime.testResearchProvider(bodyOf(request)));
  });

  app.setNotFoundHandler((request, _reply) => {
    throw notFoundError(`路由不存在：${request.method} ${request.url}`);
  });
}
