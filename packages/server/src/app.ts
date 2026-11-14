/**
 * Fastify 应用工厂（架构 §3.2 server 职责：HTTP 契约、用例编排、SSE）。
 *
 * S1-INF-02 只挂 /doctor 与根路由；业务路由（works/refs/…）由 S1-API-* 挂载。
 * 降级语义（EX-22/EX-23）经 runtime 暴露的 dbAvailable 供未来写路由判定。
 */
'use strict';

import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config';
import { createLogger, type Logger } from './logger';
import { opsRoutes } from './routes/ops.route';
import { healthRoutes } from './routes/health.route';
import { apiRoutes } from './routes/api.route';
import { chapterRoutes } from './routes/chapter.route';
import { transferRoutes } from './routes/transfer.route';
import { promptRoutes } from './routes/prompt.route';
import { backupRoutes } from './routes/backup.route';
import { registerUi } from './ui/static';
import { createOpsRuntime, type OpsRuntime } from './ops/runtime';
import { installTaskPromptResolver } from './prompts/task-prompt-resolver';
import type { DoctorRuntime } from './doctor/runtime';
import type { AuthoringRuntime } from './authoring/runtime';
import type { ChapterRuntime } from './chapter/runtime';
import type { TransferRuntime } from './transfer/runtime';
import type { BackupRuntime } from './backup/runtime';

export interface AppOptions {
  readonly config: AppConfig;
  readonly logger?: Logger;
  readonly doctor: DoctorRuntime;
  /** 对账运行时（默认按 doctor.pool + config.redisUrl 构造；测试可注入）。 */
  readonly ops?: OpsRuntime;
  /** 创作域运行时（S1-API-01）；传入后挂载 /api/v1。 */
  readonly authoring?: AuthoringRuntime;
  /** 章节/生成/SSE 运行时（S1-API-02）；传入后挂载 /api/v1。 */
  readonly chapter?: ChapterRuntime;
  /** 导出/导入运行时（S1-API-03）；传入后挂载 /api/v1。 */
  readonly transfer?: TransferRuntime;
  /** 备份/恢复运行时（S2-DATA-01）；传入后挂载 /api/v1。 */
  readonly backup?: BackupRuntime;
}

/** 构造应用（不 listen；listen 在 main.ts 的启动序末端）。 */
export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const logger = options.logger ?? createLogger('http', options.config.logLevel);
  const app = Fastify({
    logger: false, // 日志统一走 JSON lines logger（§11：正文不入日志）
    genReqId: (_req) => `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    requestIdHeader: 'x-request-id',
    bodyLimit: 1024 * 1024,
  });

  // 请求日志（JSON lines）：只记元数据，**不记 body**（§11：无 50 字以上连续正文）
  app.addHook('onResponse', async (request, reply) => {
    logger.info('request', {
      reqId: request.id,
      method: request.method,
      url: request.url,
      statusCode: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
    });
  });

  // 错误映射：统一 JSON 错误体；E_DB_UNAVAILABLE（503 + retryAfter + cause）见 errors.ts
  app.setErrorHandler((error: unknown, request, reply) => {
    const err = error as Error & { statusCode?: number };
    const statusCode = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (statusCode >= 500) {
      logger.error('request failed', {
        reqId: request.id,
        method: request.method,
        url: request.url, // 只记 URL，不记 body（50 字以上正文禁入日志）
        err: err.message,
      });
    }
    return reply.status(statusCode).send({
      error: {
        code: statusCode >= 500 ? 'E_INTERNAL' : 'E_BAD_REQUEST',
        message: statusCode >= 500 ? '服务内部错误' : err.message,
      },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    return reply.status(404).send({
      error: { code: 'E_NOT_FOUND', message: `路由不存在：${request.method} ${request.url}` },
    });
  });

  const ops = options.ops ?? createOpsRuntime(options.config, { logger, pool: options.doctor.pool });
  // P1-5：任务提示词接版本库（注入一次；pool 为空则保持「回落内置常量」）。
  installTaskPromptResolver(options.doctor.pool, logger);

  await app.register(healthRoutes, {
    doctor: options.doctor,
    // 桌面版：`/` 交给 UI 静态；Web 版保留根健康 JSON（既有行为不变）。
    serveRoot: options.config.uiDir === null,
  });
  await app.register(opsRoutes, { ops });
  if (options.authoring !== undefined) {
    await app.register(apiRoutes, {
      prefix: '/api/v1',
      runtime: options.authoring,
      logger,
    });
  }
  if (options.chapter !== undefined) {
    await app.register(chapterRoutes, {
      prefix: '/api/v1',
      runtime: options.chapter,
      logger,
    });
    await app.register(promptRoutes, {
      prefix: '/api/v1',
      runtime: options.chapter,
      logger,
    });
  }
  if (options.transfer !== undefined) {
    await app.register(transferRoutes, {
      prefix: '/api/v1',
      runtime: options.transfer,
      logger,
    });
  }
  if (options.config.uiDir !== null) {
    // 桌面版：UI 由服务自己托管（Web 版不设该环境变量，行为不变）。
    await registerUi(app, options.config.uiDir);
  }
  if (options.backup !== undefined) {
    await app.register(backupRoutes, {
      prefix: '/api/v1',
      runtime: options.backup,
      logger,
    });
  }
  return app;
}
