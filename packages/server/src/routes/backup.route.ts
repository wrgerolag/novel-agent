/**
 * 备份 / 恢复 / 全库清空路由（S2-DATA-01 / FR-17，架构接口 #53/#54）。
 */
'use strict';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import { success, toApiError, validationError } from '../api/errors';
import type { BackupRuntime } from '../backup/runtime';
import type { Logger } from '../logger';

export interface BackupRoutesOptions {
  readonly runtime: BackupRuntime;
  readonly logger: Logger;
}

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  const body: unknown = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return {};
  }
  return body as Record<string, unknown>;
}

export async function backupRoutes(app: FastifyInstance, options: BackupRoutesOptions): Promise<void> {
  const { runtime, logger } = options;

  app.setErrorHandler((error: unknown, request, reply) => {
    const mapped = toApiError(error);
    if (mapped.status >= 500) {
      logger.error('备份 API 失败', {
        reqId: request.id,
        url: request.url,
        code: mapped.body.code,
        err: (error as Error)?.message,
      });
    }
    return reply.status(mapped.status).send({ ...mapped.body, requestId: request.id });
  });

  app.post('/backup', async (request, reply) => {
    const body = bodyOf(request);
    return reply.status(201).send(success(await runtime.create(body), request.id));
  });

  app.get('/backups', async (request, reply) => {
    return reply.send(success(await runtime.list(), request.id));
  });

  app.post('/restore', async (request, reply) => {
    const body = bodyOf(request);
    const backupId = body.backupId ?? body.backup_id;
    if (typeof backupId !== 'string' || backupId === '') {
      throw validationError('backupId 必传');
    }
    return reply.send(
      success(
        await runtime.restore({
          backupId,
          ...(typeof body.passphrase === 'string' ? { passphrase: body.passphrase } : {}),
        }),
        request.id,
      ),
    );
  });

  app.post('/data/purge', async (request, reply) => {
    const body = bodyOf(request);
    return reply.send(success(await runtime.purgeAll({ confirm: body.confirm }), request.id));
  });
}
