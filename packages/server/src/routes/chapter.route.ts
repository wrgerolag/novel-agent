/**
 * 章节 / 版本 / 生成 / SSE 路由（S1-API-02；接口组 25–37、42–43）。
 *
 * SSE 用原生响应（reply.hijack）：meta 首帧、token 增量、done/error 末帧，
 * Last-Event-ID 从环形缓冲补发；超出缓冲发 `resync` 让前端改拉 GET /generations/{id}。
 */
'use strict';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { success, toApiError, validationError } from '../api/errors';
import type { ChapterRuntime } from '../chapter/runtime';
import type { SseFrame } from '@novel/storage';
import type { Logger } from '../logger';

export interface ChapterRoutesOptions {
  readonly runtime: ChapterRuntime;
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

function queryOf(request: FastifyRequest): Record<string, unknown> {
  return (request.query ?? {}) as Record<string, unknown>;
}

function intQuery(value: unknown, field: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw validationError(`${field} 必须是正整数`);
  return parsed;
}

function rowVersionOf(body: Record<string, unknown>): number {
  const parsed = Number(body.row_version ?? body.rowVersion);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw validationError('row_version 必传且必须是非负整数');
  }
  return parsed;
}

function send<T>(reply: FastifyReply, request: FastifyRequest, data: T, status = 200): FastifyReply {
  return reply.status(status).send(success(data, request.id));
}

function lastEventIdOf(request: FastifyRequest): string | undefined {
  const header = request.headers['last-event-id'];
  if (typeof header === 'string' && header !== '') return header;
  const query = queryOf(request);
  return typeof query.lastEventId === 'string' && query.lastEventId !== ''
    ? query.lastEventId
    : undefined;
}

function writeFrame(raw: NodeJS.WritableStream, frame: SseFrame): void {
  raw.write(`id: ${frame.id}\nevent: ${frame.event}\ndata: ${frame.data}\n\n`);
}

export async function chapterRoutes(app: FastifyInstance, options: ChapterRoutesOptions): Promise<void> {
  const { runtime, logger } = options;

  app.setErrorHandler((error: unknown, request, reply) => {
    const mapped = toApiError(error);
    if (mapped.status >= 500) {
      logger.error('章节 API 失败', {
        reqId: request.id,
        method: request.method,
        url: request.url,
        code: mapped.body.code,
        err: (error as Error)?.message,
      });
    }
    return reply.status(mapped.status).send({ ...mapped.body, requestId: request.id });
  });

  // ── 章节（#25–#28） ────────────────────────────────────────────────────
  app.get('/works/:id/chapters', async (request, reply) => {
    const query = queryOf(request);
    const volumeNo = intQuery(query.volumeNo ?? query.volume_no, 'volumeNo');
    const data = await runtime.listChapters(params(request).id ?? '', {
      ...(typeof query.cursor === 'string' ? { cursor: query.cursor } : {}),
      ...(intQuery(query.limit, 'limit') === undefined ? {} : { limit: Number(query.limit) }),
      ...(volumeNo === undefined ? {} : { volumeNo }),
      ...(typeof query.status === 'string' ? { status: query.status } : {}),
    });
    return send(reply, request, data);
  });

  app.post('/chapters', async (request, reply) => {
    return send(reply, request, await runtime.createChapter(bodyOf(request)), 201);
  });

  app.get('/chapters/:id', async (request, reply) => {
    return send(reply, request, await runtime.getChapter(params(request).id ?? ''));
  });

  // #68 本章最近一次主笔生成的发送清单（manifest 即发送清单，架构 §8.1；只读、不重算）
  app.get('/chapters/:id/context', async (request, reply) => {
    return send(reply, request, await runtime.getChapterContext(params(request).id ?? ''));
  });

  // P0-3 「像不像」贴合度（observe）：生成章 vs 文风锚参考书声线，纯统计、不阻断
  app.get('/chapters/:id/style-closeness', async (request, reply) => {
    return send(reply, request, await runtime.getStyleCloseness(params(request).id ?? ''));
  });

  app.patch('/chapters/:id', async (request, reply) => {
    const body = bodyOf(request);
    const rowVersion = rowVersionOf(body);
    const patch: Record<string, unknown> = {};
    if (body.title !== undefined) patch.title = body.title;
    if (body.volumeNo !== undefined) patch.volumeNo = Number(body.volumeNo);
    else if (body.volume_no !== undefined) patch.volumeNo = Number(body.volume_no);
    if (body.orderIndex !== undefined) patch.orderIndex = Number(body.orderIndex);
    else if (body.order_index !== undefined) patch.orderIndex = Number(body.order_index);
    return send(
      reply,
      request,
      await runtime.updateChapter(params(request).id ?? '', rowVersion, patch),
    );
  });

  // ── 版本（#29–#31） ────────────────────────────────────────────────────
  app.post('/chapters/:id/versions', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.saveVersion(params(request).id ?? '', body),
      201,
    );
  });

  app.get('/chapters/:id/versions', async (request, reply) => {
    return send(reply, request, await runtime.listVersions(params(request).id ?? ''));
  });

  app.get('/versions/:id', async (request, reply) => {
    return send(reply, request, await runtime.getVersion(params(request).id ?? ''));
  });

  app.post('/chapters/:id/rollback', async (request, reply) => {
    const body = bodyOf(request);
    const versionId = body.versionId ?? body.version_id;
    if (typeof versionId !== 'string' || versionId === '') throw validationError('versionId 必传');
    return send(reply, request, await runtime.rollback(params(request).id ?? '', versionId), 201);
  });

  app.post('/chapters/:id/adopt', async (request, reply) => {
    const body = request.body === undefined ? {} : bodyOf(request);
    const versionId = body.versionId ?? body.version_id;
    return send(
      reply,
      request,
      await runtime.adopt(
        params(request).id ?? '',
        typeof versionId === 'string' && versionId !== '' ? versionId : undefined,
      ),
    );
  });

  // ── 修订稿 pending / 合并（FR-08） ─────────────────────────────────────
  app.get('/chapters/:id/revisions', async (request, reply) => {
    return send(reply, request, await runtime.listPendingRevisions(params(request).id ?? ''));
  });

  app.post('/chapters/:id/revisions/:versionId/merge', async (request, reply) => {
    const body = bodyOf(request);
    if (typeof body.body !== 'string' || body.body.trim() === '') {
      throw validationError('body 必传（逐段确认后的合并正文）');
    }
    const hasRowVersion = body.row_version !== undefined || body.rowVersion !== undefined;
    return send(
      reply,
      request,
      await runtime.mergeRevision(params(request).id ?? '', params(request).versionId ?? '', {
        body: body.body,
        ...(hasRowVersion ? { rowVersion: rowVersionOf(body) } : {}),
      }),
      201,
    );
  });

  app.post('/chapters/:id/revisions/:versionId/discard', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.discardRevision(params(request).id ?? '', params(request).versionId ?? ''),
    );
  });

  // ── 审稿清单不可变快照（FR-07） ────────────────────────────────────────
  app.post('/chapters/:id/review-snapshots', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.createReviewSnapshot(params(request).id ?? '', bodyOf(request)),
      201,
    );
  });

  app.get('/chapters/:id/review-snapshots', async (request, reply) => {
    return send(reply, request, await runtime.listReviewSnapshots(params(request).id ?? ''));
  });

  // ── 恢复候选（FR-16） ──────────────────────────────────────────────────
  app.get('/works/:id/recovery-candidates', async (request, reply) => {
    return send(reply, request, await runtime.listRecoveryCandidates(params(request).id ?? ''));
  });

  for (const action of ['resume', 'discard'] as const) {
    app.post(`/recovery-candidates/:id/${action}`, async (request, reply) => {
      return send(
        reply,
        request,
        await runtime.resolveRecoveryCandidate(params(request).id ?? '', action),
      );
    });
  }

  // ── 生成（#33、#36） ───────────────────────────────────────────────────
  // 批量串行生成（PRD FR-06.8）：一条任务挂 N 章，进度看 GET /tasks/{id}。
  app.post('/works/:id/chapters/batch-generations', async (request, reply) => {
    const body = bodyOf(request);
    const chapterNos = Array.isArray(body.chapterNos)
      ? body.chapterNos.filter((item): item is number => typeof item === 'number' && Number.isInteger(item))
      : [];
    const headerKey = request.headers['idempotency-key'];
    const auditEveryRaw = Number(body.auditEvery);
    const result = await runtime.startBatchGeneration(params(request).id ?? '', {
      chapterNos,
      ...(typeof body.autonomy === 'string' ? { autonomy: body.autonomy } : {}),
      ...(typeof body.autoAudit === 'boolean' ? { autoAudit: body.autoAudit } : {}),
      ...(Number.isFinite(auditEveryRaw) && auditEveryRaw > 0 ? { auditEvery: auditEveryRaw } : {}),
      ...(typeof headerKey === 'string' && headerKey !== '' ? { idempotencyKey: headerKey } : {}),
    });
    return send(reply, request, result, result.deduped ? 200 : 202);
  });

  // 批量采纳草稿定稿：一个事务，任一章不可采纳就整批 409。
  app.post('/chapters/adopt-batch', async (request, reply) => {
    const body = bodyOf(request);
    const workId = String(body.workId ?? body.work_id ?? '');
    if (workId === '') throw validationError('workId 必传');
    if (!Array.isArray(body.chapterIds)) throw validationError('chapterIds 必须是数组');
    return send(
      reply,
      request,
      await runtime.adoptChapters(
        workId,
        body.chapterIds.filter((item): item is string => typeof item === 'string'),
      ),
    );
  });

  app.post('/chapters/:id/generations', async (request, reply) => {
    const body = bodyOf(request);
    if (body.kind !== undefined && body.kind !== 'chapter') {
      throw validationError('当前仅支持 kind=chapter');
    }
    const headerKey = request.headers['idempotency-key'];
    const idempotencyKey =
      (typeof headerKey === 'string' && headerKey !== '' ? headerKey : undefined) ??
      (typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined);
    const result = await runtime.startGeneration(params(request).id ?? '', {
      ...(typeof body.autonomy === 'string' ? { autonomy: body.autonomy } : {}),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    return send(reply, request, result, result.deduped ? 200 : 202);
  });

  app.post('/chapters/:id/regenerate', async (request, reply) => {
    const result = await runtime.regenerate(params(request).id ?? '');
    return send(reply, request, result, 202);
  });

  app.get('/generations/:id', async (request, reply) => {
    return send(reply, request, await runtime.getGeneration(params(request).id ?? ''));
  });

  // ── SSE（#34） ─────────────────────────────────────────────────────────
  app.get('/generations/:id/stream', async (request, reply) => {
    const generationId = params(request).id ?? '';
    const generation = await runtime.getGeneration(generationId);
    const lastId = lastEventIdOf(request);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    let closed = false;
    let heartbeat: NodeJS.Timeout | null = null;
    let unsubscribe: (() => void) | null = null;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat !== null) clearInterval(heartbeat);
      unsubscribe?.();
    };
    const end = (): void => {
      cleanup();
      if (!raw.writableEnded) raw.end();
    };
    raw.on('close', cleanup);

    const frames = runtime.hub.frames(generationId);
    if (
      lastId !== undefined &&
      lastId !== '0' &&
      frames.length > 0 &&
      !runtime.hub.hasFrame(generationId, lastId)
    ) {
      raw.write(
        `event: resync\ndata: ${JSON.stringify({ generationId, reason: 'buffer_overflow' })}\n\n`,
      );
      end();
      return;
    }
    if (frames.length === 0 && ['completed', 'failed', 'aborted'].includes(generation.status)) {
      raw.write(
        `event: resync\ndata: ${JSON.stringify({ generationId, reason: 'not_in_memory' })}\n\n`,
      );
      end();
      return;
    }

    heartbeat = setInterval(() => {
      if (!closed) raw.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();

    const opened = runtime.hub.open(
      generationId,
      lastId,
      (frame) => {
        if (closed) return;
        writeFrame(raw, frame);
        if (frame.event === 'done' || frame.event === 'error') end();
      },
      () => end(),
    );
    unsubscribe = opened.unsubscribe;
  });

  // ── 任务（#42–#43） ────────────────────────────────────────────────────
  // ── 预算与用量（S2-API-02；FR-14/18） ─────────────────────────────────
  app.get('/works/:id/budget', async (request, reply) => {
    return send(reply, request, await runtime.getBudget(params(request).id ?? ''));
  });

  app.put('/works/:id/budget', async (request, reply) => {
    return send(reply, request, await runtime.putBudget(params(request).id ?? '', bodyOf(request)));
  });

  app.get('/works/:id/usage', async (request, reply) => {
    const query = queryOf(request);
    const parse = (key: string): Date | undefined => {
      const raw = query[key];
      if (raw === undefined || raw === '') return undefined;
      const date = new Date(String(raw));
      if (Number.isNaN(date.getTime())) throw validationError(`${key} 必须是合法时间`);
      return date;
    };
    const from = parse('from');
    const to = parse('to');
    return send(
      reply,
      request,
      await runtime.getUsage(
        params(request).id ?? '',
        from === undefined && to === undefined ? undefined : { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) },
      ),
    );
  });

  app.get('/works/:id/stats', async (request, reply) => {
    const query = queryOf(request);
    const parse = (key: string): Date | undefined => {
      const raw = query[key];
      if (raw === undefined || raw === '') return undefined;
      const date = new Date(String(raw));
      if (Number.isNaN(date.getTime())) throw validationError(`${key} 必须是合法时间`);
      return date;
    };
    const from = parse('from');
    const to = parse('to');
    const volumeRaw = query.volumeNo ?? query.volume_no;
    const volumeNo =
      volumeRaw === undefined || volumeRaw === '' ? undefined : intQuery(volumeRaw, 'volumeNo');
    return send(
      reply,
      request,
      await runtime.getStats(params(request).id ?? '', {
        ...(volumeNo === undefined ? {} : { volumeNo }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      }),
    );
  });

  // 写作日报（批次 2.4）：只读聚合 chapter_versions，不新增埋点。
  app.get('/works/:id/writing-daily', async (request, reply) => {
    const days = intQuery(queryOf(request).days, 'days');
    return send(
      reply,
      request,
      await runtime.getWritingDaily(params(request).id ?? '', days === undefined ? {} : { days }),
    );
  });

  // 过程仪表（批次 4）：只读聚合，口径与 /stats 一致（内容 chapters / 生成 generations / 文风 style_reports）。
  app.get('/works/:id/process-metrics', async (request, reply) => {
    const query = queryOf(request);
    const days = intQuery(query.days, 'days');
    const volumeNo = intQuery(query.volumeNo ?? query.volume_no, 'volumeNo');
    return send(
      reply,
      request,
      await runtime.getProcessMetrics(params(request).id ?? '', {
        ...(days === undefined ? {} : { days }),
        ...(volumeNo === undefined ? {} : { volumeNo }),
      }),
    );
  });

  // 续写（3.3 消费端）：结果只回面板，不写版本、不建 generation。
  app.post('/chapters/:id/continuation', async (request, reply) => {
    return send(reply, request, await runtime.continueScene(params(request).id ?? '', bodyOf(request)));
  });

  // 通读模式（批次 7.2）：按章号分页取当前版本正文，只读。
  app.get('/works/:id/manuscript', async (request, reply) => {
    const query = queryOf(request);
    const fromChapterNo = intQuery(query.fromChapterNo ?? query.from_chapter_no, 'fromChapterNo');
    const limit = intQuery(query.limit, 'limit');
    return send(
      reply,
      request,
      await runtime.getManuscript(params(request).id ?? '', {
        ...(fromChapterNo === undefined ? {} : { fromChapterNo }),
        ...(limit === undefined ? {} : { limit }),
      }),
    );
  });

  // 设定实体 → 章节反查（批次 6.4）：改设定前先看这处改动会碰到哪几章。
  app.post('/works/:id/entity-impact', async (request, reply) => {
    return send(reply, request, await runtime.getEntityImpact(params(request).id ?? '', bodyOf(request)));
  });

  // 6.4 补漏：把反查到的章节标为待复核（用户点击才执行，不自动改稿）。
  app.post('/works/:id/entity-impact/mark-stale', async (request, reply) => {
    return send(reply, request, await runtime.markEntityImpactStale(params(request).id ?? '', bodyOf(request)));
  });

  // 确定性校对（批次 6.1）：零 token，结果进 style_findings
  app.post('/chapters/:id/proofread', async (request, reply) => {
    return send(reply, request, await runtime.runProofread(params(request).id ?? ''));
  });

  // 全文受控替换（批次 6.2）：预览命中 → 逐处确认 → 产新版本
  app.post('/chapters/:id/replacements/preview', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.previewReplacements(params(request).id ?? '', {
        ...(typeof body.query === 'string' ? { query: body.query } : {}),
        ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      }),
    );
  });

  app.post('/chapters/:id/replacements/apply', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.applyReplacements(params(request).id ?? '', {
        ...(typeof body.query === 'string' ? { query: body.query } : {}),
        ...(typeof body.replacement === 'string' ? { replacement: body.replacement } : {}),
        ...(body.spans === undefined ? {} : { spans: body.spans }),
      }),
    );
  });

  // 局部建议（批次 5）：选区 → 2/3 条候选；不建 generation、不写版本。
  app.post('/chapters/:id/suggestions', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.suggestSegment(params(request).id ?? '', {
        ...(typeof body.mode === 'string' ? { mode: body.mode } : {}),
        selection: typeof body.selection === 'string' ? body.selection : '',
        ...(typeof body.context === 'string' ? { context: body.context } : {}),
      }),
    );
  });

  // ── 文风修订 / 仿写优化（S2-AI-04；FR-08 / FR-12.5） ───────────────────
  app.post('/chapters/:id/style-revisions', async (request, reply) => {
    const body = request.body === undefined ? {} : bodyOf(request);
    return send(reply, request, await runtime.reviseChapterStyle(params(request).id ?? '', body), 201);
  });

  app.get('/chapters/:id/style-revisions', async (request, reply) => {
    return send(reply, request, await runtime.listStyleRevisions(params(request).id ?? ''));
  });

  // ── AI 文风风险（S3-AI-02；FR-23，只提示不拦截） ─────────────────────
  app.post('/chapters/:id/ai-style', async (request, reply) => {
    return send(reply, request, await runtime.runAiStyleCheck(params(request).id ?? ''));
  });

  app.get('/chapters/:id/ai-style', async (request, reply) => {
    return send(reply, request, await runtime.getAiStyleReport(params(request).id ?? ''));
  });

  // ── 文风风险审查项与反馈（S3-AI-03；#63）：只提示不拦截 ────────────────
  app.get('/works/:id/style-findings', async (request, reply) => {
    const query = request.query === undefined ? {} : (request.query as Record<string, unknown>);
    return send(
      reply,
      request,
      await runtime.listStyleFindings(params(request).id ?? '', {
        ...query,
        ...(typeof query.chapterId === 'string' ? { chapterId: query.chapterId } : {}),
      }),
    );
  });

  app.get('/works/:id/ai-style-trend', async (request, reply) => {
    return send(reply, request, await runtime.getStyleFindingTrend(params(request).id ?? ''));
  });

  /**
   * 作品文风基线（D2）：voiceDrift 跟作者自己的章比。
   * 读接口同时回答「能不能建」（eligibleChapters vs minChapters），
   * 免得作者点一次重建才知道章数不够。
   */
  app.get('/works/:id/style-baseline', async (request, reply) => {
    return send(reply, request, await runtime.getStyleBaseline(params(request).id ?? ''));
  });

  app.post('/works/:id/style-baseline/rebuild', async (request, reply) => {
    return send(reply, request, await runtime.rebuildStyleBaseline(params(request).id ?? ''));
  });

  app.get('/works/:id/voice-prints', async (request, reply) => {
    return send(reply, request, await runtime.getVoicePrints(params(request).id ?? ''));
  });

  app.post('/works/:id/voice-prints/rebuild', async (request, reply) => {
    return send(reply, request, await runtime.rebuildVoicePrints(params(request).id ?? ''));
  });

  // 盲评（S-04）：配对里不含来源；标签由服务端按 ref 判定后落库
  app.get('/works/:id/blind-review', async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    return send(
      reply,
      request,
      await runtime.listBlindReview(params(request).id ?? '', {
        limit: query['limit'] ?? 20,
        offset: query['offset'] ?? 0,
      }),
    );
  });

  app.post('/works/:id/blind-review/ratings', async (request, reply) => {
    return send(reply, request, await runtime.saveBlindRating(params(request).id ?? '', bodyOf(request)));
  });

  app.get('/works/:id/blind-review/report', async (request, reply) => {
    return send(reply, request, await runtime.getBlindReviewReport(params(request).id ?? ''));
  });

  // 叙事多样性（D7）：只提示不阻断
  app.get('/works/:id/narrative-diversity', async (request, reply) => {
    return send(reply, request, await runtime.getNarrativeDiversity(params(request).id ?? ''));
  });

  // D3 个人词表：回炼 / 列表 / 作者裁决（确认后并入门禁，驳回后不再提示）
  app.get('/works/:id/style-lexicon', async (request, reply) => {
    return send(reply, request, await runtime.listPersonalLexicon(params(request).id ?? ''));
  });

  app.post('/works/:id/style-lexicon/propose', async (request, reply) => {
    return send(reply, request, await runtime.proposePersonalLexicon(params(request).id ?? ''));
  });

  app.post('/works/:id/style-lexicon/confirm', async (request, reply) => {
    return send(reply, request, await runtime.decidePersonalLexicon(params(request).id ?? '', bodyOf(request)));
  });

  app.post('/style-findings/:id/feedback', async (request, reply) => {
    return send(reply, request, await runtime.updateStyleFinding(params(request).id ?? '', bodyOf(request)));
  });

  // ── 一致性校验（S2-AI-03；FR-07 LLM 层 + 忽略回流 + 校准） ─────────────
  app.post('/chapters/:id/consistency-checks', async (request, reply) => {
    return send(reply, request, await runtime.runConsistencyCheck(params(request).id ?? ''));
  });

  app.post('/consistency-issues/:id/ignore', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.ignoreConsistencyIssue(params(request).id ?? '', bodyOf(request)),
    );
  });

  app.post('/consistency-issues/:id/reopen', async (request, reply) => {
    return send(reply, request, await runtime.reopenConsistencyIssue(params(request).id ?? ''));
  });

  app.post('/works/:id/consistency-issues/calibration', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.importConsistencyCalibration(params(request).id ?? '', bodyOf(request)),
    );
  });

  // ── 多模型流水线（S2-AI-06；FR-22） ──────────────────────────────────
  app.get('/works/:id/pipeline', async (request, reply) => {
    return send(reply, request, await runtime.getPipeline(params(request).id ?? ''));
  });

  app.put('/works/:id/pipeline', async (request, reply) => {
    return send(reply, request, await runtime.putPipeline(params(request).id ?? '', bodyOf(request)));
  });

  // 架构 §6 接口 58：记忆文件登记 / 刷新 / 删除（S2-API-03）
  app.get('/works/:id/memory', async (request, reply) => {
    return send(reply, request, await runtime.getMemoryFile(params(request).id ?? ''));
  });

  app.post('/works/:id/memory/refresh', async (request, reply) => {
    return send(reply, request, await runtime.refreshMemoryFile(params(request).id ?? ''), 202);
  });

  app.delete('/works/:id/memory/file', async (request, reply) => {
    return send(reply, request, await runtime.deleteMemoryFile(params(request).id ?? ''));
  });

  // 架构 §6 接口 59：巡检任务（POST 建任务 → GET /audits/:id 取结果）
  app.post('/works/:id/audits', async (request, reply) => {
    return send(reply, request, await runtime.startAudit(params(request).id ?? '', bodyOf(request)), 202);
  });

  app.get('/audits/:id', async (request, reply) => {
    const query = queryOf(request);
    const workId =
      typeof query.work_id === 'string'
        ? query.work_id
        : typeof query.workId === 'string'
          ? query.workId
          : '';
    if (workId === '') throw validationError('work_id 必传');
    return send(reply, request, await runtime.getAudit(workId, params(request).id ?? ''));
  });

  app.get('/tasks', async (request, reply) => {
    const query = queryOf(request);
    const workId =
      typeof query.work_id === 'string'
        ? query.work_id
        : typeof query.workId === 'string'
          ? query.workId
          : undefined;
    return send(
      reply,
      request,
      await runtime.listTasks({
        ...(workId === undefined ? {} : { workId }),
        ...(typeof query.status === 'string' ? { status: query.status } : {}),
        ...(typeof query.cursor === 'string' ? { cursor: query.cursor } : {}),
        ...(intQuery(query.limit, 'limit') === undefined ? {} : { limit: Number(query.limit) }),
      }),
    );
  });

  app.get('/tasks/:id', async (request, reply) => {
    return send(reply, request, await runtime.getTask(params(request).id ?? ''));
  });

  for (const action of ['pause', 'resume', 'cancel', 'retry'] as const) {
    app.post(`/tasks/:id/${action}`, async (request, reply) => {
      return send(reply, request, await runtime.controlTask(params(request).id ?? '', action));
    });
  }

  // S2-AI-05：回退到章检查点（后继章节标 stale，返回数量与清单）。
  app.post('/tasks/:id/rollback', async (request, reply) => {
    const body = request.body === undefined ? {} : bodyOf(request);
    return send(
      reply,
      request,
      await runtime.controlTask(params(request).id ?? '', 'rollback', body),
    );
  });

}
