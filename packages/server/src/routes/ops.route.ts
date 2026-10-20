/**
 * `/ops/reconcile`（接口 56 / FR-16 / EX-24）。
 *
 * - `POST`：触发对账 → `{repaired, drifted, details, invariants}`（PG 不可用时 503）
 * - `GET` ：上次报告 + 当前不变式（不触发修复，供排障页 5s 轮询）
 *
 * 为什么不是后台定时器专属接口：ADR-07 的 `reconcileTick` 由任务引擎每 30s 跑，
 * 这里是**手动触发同一份逻辑**的入口——POC-06 与用户排障都指向它，口径不会分叉。
 */
'use strict';

import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { OpsDbUnavailableError, type OpsRuntime, type ReconcileRequest } from '../ops/runtime';

export const opsRoutes: FastifyPluginAsync<{ ops: OpsRuntime }> = async (
  fastify: FastifyInstance,
  options,
) => {
  fastify.post<{ Body: ReconcileRequest | undefined }>('/ops/reconcile', async (request, reply) => {
    try {
      const body = request.body ?? {};
      const report = await options.ops.reconcile({
        ...(body.scope === 'queue' || body.scope === 'all' ? { scope: body.scope } : {}),
        ...(body.mode === 'boot' || body.mode === 'tick' ? { mode: body.mode } : {}),
      });
      return reply.send(report);
    } catch (error) {
      if (error instanceof OpsDbUnavailableError) {
        return reply.status(503).send({
          error: {
            code: error.code,
            message: error.message,
            retryAfter: error.retryAfter,
            detail: { cause: 'connect_failed' },
          },
        });
      }
      throw error;
    }
  });

  fastify.get('/ops/reconcile', async (_request, reply) => {
    try {
      const invariants = await options.ops.invariants();
      return reply.send({ last: options.ops.lastReport(), invariants });
    } catch (error) {
      if (error instanceof OpsDbUnavailableError) {
        return reply.status(503).send({
          error: {
            code: error.code,
            message: error.message,
            retryAfter: error.retryAfter,
            detail: { cause: 'connect_failed' },
          },
        });
      }
      throw error;
    }
  });
};
