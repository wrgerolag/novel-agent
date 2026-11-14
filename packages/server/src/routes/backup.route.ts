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

  /**
   * 备份健康度（S-11）：首页据此显示「已经 N 天没备份」。
   * 只读账本，轮询代价可以忽略。
   */
  app.get('/backups/health', async (request, reply) => {
    return reply.send(success(await runtime.health(), request.id));
  });

  /**
   * 恢复演练（S-11）：恢复到一次性演练库 → 跑核心断言 → 删库。
   * 不接收 backupId 时演练最近一份；**不覆盖正式库**。
   */
  app.post('/backups/drill', async (request, reply) => {
    const body = bodyOf(request);
    const backupId = body.backupId ?? body.backup_id;
    return reply.send(
      success(
        await runtime.drill({
          ...(typeof backupId === 'string' && backupId !== '' ? { backupId } : {}),
          ...(typeof body.passphrase === 'string' ? { passphrase: body.passphrase } : {}),
        }),
        request.id,
      ),
    );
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
