/**
 * 提示词版本库 / 校准 / A-B 路由（S2-AI-02；架构接口 #60 之后的新增组）。
 *
 * 口径：
 * - 保存版本前做纯净检查（EX-17），命中即 422，不落库；
 * - 回滚 = 切回旧版本（不新增版本）；历史生成仍保留 `prompt_versions_json`；
 * - A/B：同一章用两个 L4 版本各生成一次，比较后 `choose` 可直接采纳。
 */
'use strict';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { success, toApiError, validationError } from '../api/errors';
import type { ChapterRuntime } from '../chapter/runtime';
import type { Logger } from '../logger';

export interface PromptRoutesOptions {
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

export async function promptRoutes(app: FastifyInstance, options: PromptRoutesOptions): Promise<void> {
  const { runtime, logger } = options;

  app.setErrorHandler((error: unknown, request, reply) => {
    const mapped = toApiError(error);
    if (mapped.status >= 500) {
      logger.error('提示词 API 失败', {
        reqId: request.id,
        url: request.url,
        code: mapped.body.code,
        err: (error as Error)?.message,
      });
    }
    return reply.status(mapped.status).send({ ...mapped.body, requestId: request.id });
  });

  app.get('/works/:id/prompts', async (request, reply) => {
    const data = await runtime.listPrompts(params(request).id ?? '');
    return reply.send(success(data, request.id));
  });

  app.post('/prompt-templates/:id/versions', async (request, reply) => {
    const body = bodyOf(request);
    return reply
      .status(201)
      .send(success(await runtime.createPromptVersion(params(request).id ?? '', body), request.id));
  });

  app.post('/prompt-templates/:id/rollback', async (request, reply) => {
    const body = bodyOf(request);
    const versionId = body.versionId ?? body.version_id;
    if (typeof versionId !== 'string' || versionId === '') throw validationError('versionId 必传');
    return reply.send(
      success(await runtime.rollbackPrompt(params(request).id ?? '', versionId), request.id),
    );
  });

  app.get('/models/:id/calibrations', async (request, reply) => {
    return reply.send(success(await runtime.listCalibrations(params(request).id ?? ''), request.id));
  });

  app.put('/models/:id/calibrations/:layer', async (request, reply) => {
    return reply.send(
      success(
        await runtime.putCalibration(
          params(request).id ?? '',
          params(request).layer ?? '',
          bodyOf(request),
        ),
        request.id,
      ),
    );
  });

  app.post('/chapters/:id/ab-tests', async (request, reply) => {
    return reply
      .status(202)
      .send(success(await runtime.startAbTest(params(request).id ?? '', bodyOf(request)), request.id));
  });

  app.get('/ab-tests/:id', async (request, reply) => {
    return reply.send(success(await runtime.getAbTest(params(request).id ?? ''), request.id));
  });

  app.post('/ab-tests/:id/choose', async (request, reply) => {
    return reply
      .status(200)
      .send(success(await runtime.chooseAbTest(params(request).id ?? '', bodyOf(request)), request.id));
  });
}
