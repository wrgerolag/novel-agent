/**
 * 导出/导入路由（S1-API-03；接口组 #49/#50）。
 */
'use strict';

import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';

import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { limitError, success, toApiError, validationError } from '../api/errors';
import type { Logger } from '../logger';
import type { TransferRuntime } from '../transfer/runtime';

export interface TransferRoutesOptions {
  readonly runtime: TransferRuntime;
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

function send<T>(reply: FastifyReply, request: FastifyRequest, data: T, status = 200): FastifyReply {
  return reply.status(status).send(success(data, request.id));
}

export async function transferRoutes(app: FastifyInstance, options: TransferRoutesOptions): Promise<void> {
  const { runtime, logger } = options;

  app.setErrorHandler((error: unknown, request, reply) => {
    const mapped = toApiError(error);
    if (mapped.status >= 500) {
      logger.error('导出/导入 API 失败', {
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

  // ── 导出（#49） ────────────────────────────────────────────────────────
  app.post('/works/:id/export', async (request, reply) => {
    const body = bodyOf(request);
    const result = await runtime.createExport(params(request).id ?? '', {
      format: body.format,
      scope: body.scope,
    });
    return send(reply, request, result, 202);
  });

  // 可读全量导出（批次 7.4）：JSON + Markdown 结构包，立即下载，不落 exports 表。
  app.get('/works/:id/readable-export', async (request, reply) => {
    const allVersions = queryOf(request).allVersions === '1';
    const built = await runtime.buildReadableArchive(params(request).id ?? '', { allVersions });
    return reply
      .header('content-type', 'application/zip')
      .header(
        'content-disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(built.fileName)}`,
      )
      .send(built.buffer);
  });

  app.get('/exports/:id', async (request, reply) => {
    return send(reply, request, await runtime.getExport(params(request).id ?? ''));
  });

  app.get('/exports/:id/download', async (request, reply) => {
    const download = await runtime.downloadExport(params(request).id ?? '');
    return reply
      .header('content-type', download.mimeType)
      .header(
        'content-disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(download.fileName)}`,
      )
      .send(createReadStream(download.path));
  });

  // ── 导入（#50） ────────────────────────────────────────────────────────
  app.post('/imports', async (request, reply) => {
    const query = queryOf(request);
    let file;
    try {
      file = await request.file();
    } catch (error) {
      const err = error as { code?: string };
      if (err.code === 'FST_REQ_FILE_TOO_LARGE') throw limitError('导入文件上限 200MB');
      throw error;
    }
    if (file === undefined) throw validationError('缺少 multipart 文件字段');
    if (file.fieldname !== 'file') throw validationError('文件字段名必须是 file');
    const tempPath = join(tmpdir(), `novel-import-${randomUUID()}${extname(file.filename)}`);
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
      const created = await runtime.createImport({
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

  app.get('/imports', async (request, reply) => {
    const query = queryOf(request);
    const workId =
      typeof query.work_id === 'string'
        ? query.work_id
        : typeof query.workId === 'string'
          ? query.workId
          : undefined;
    return send(reply, request, await runtime.listImports(workId));
  });

  app.get('/imports/:id', async (request, reply) => {
    return send(reply, request, await runtime.getImport(params(request).id ?? ''));
  });

  app.post('/imports/:id/parse', async (request, reply) => {
    return send(reply, request, await runtime.parseImport(params(request).id ?? ''));
  });

  app.patch('/imports/:id/chapters', async (request, reply) => {
    const body = bodyOf(request);
    return send(
      reply,
      request,
      await runtime.updateImportChapters(params(request).id ?? '', body.chapters),
    );
  });

  app.post('/imports/:id/preview', async (request, reply) => {
    return send(reply, request, await runtime.previewImport(params(request).id ?? ''));
  });

  app.post('/imports/:id/commit', async (request, reply) => {
    return send(reply, request, await runtime.commitImport(params(request).id ?? ''), 201);
  });

  /**
   * 续写桥接（FR-12 增强）：把库内参考书的正文落地成本作品自有章节。
   *
   * 放在 transfer 侧而不是 authoring 侧：它和 `/imports/:id/commit` 做的是同一件事
   * （外部正文 → `chapters` + `chapter_versions(origin='import')` + 规则体检），
   * 只是正文来源从"上传的文件"换成"已入库的 `ref_chapters` 区间"。
   * 路径参数名沿用 `/works/:id/refs/:refId/...`，与 api 侧同一棵树，不新造参数名。
   */
  app.post('/works/:id/refs/:refId/materialize-manuscript', async (request, reply) => {
    return send(
      reply,
      request,
      await runtime.materializeManuscriptFromRef(params(request).id ?? '', params(request).refId ?? ''),
      201,
    );
  });

  // S2-AI-06：`detector=fullbook_llm` 只筛巡检官产出（与规则检测 rule/llm 分开看）。
  app.get('/works/:id/consistency-issues', async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    return send(
      reply,
      request,
      await runtime.listIssues(params(request).id ?? '', {
        ...(typeof query.detector === 'string' ? { detector: query.detector } : {}),
        ...(typeof query.status === 'string' ? { status: query.status } : {}),
        limit: Number(query.limit ?? 50),
      }),
    );
  });

}
