/**
 * GET /doctor（架构 §11；响应即 ops/healthcheck 打印的同一份 JSON）。
 */
'use strict';

import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { DoctorRuntime } from '../doctor/runtime';

/** /doctor 路由插件（响应体为 DoctorReport）。 */
export const healthRoutes: FastifyPluginAsync<{
  doctor: DoctorRuntime;
  /** 桌面版由 UI 静态托管占用 `/`，此时不注册根健康 JSON（见 app.ts）。 */
  serveRoot?: boolean;
}> = async (fastify: FastifyInstance, options) => {
  fastify.get('/doctor', async (_request, reply) => {
    const report = await options.doctor.runDoctor();
    // HTTP 状态码仍为 200：db:fail 等是**状态**而非传输错误（EX-22 用 overall 表达），
    // 写操作的 503 由路由层按 dbAvailable 判定（见 errors.ts）。
    return reply.send(report);
  });

  if (options.serveRoot !== false) {
    fastify.get('/', async () => ({
      name: 'novel-agent',
      doctor: '/doctor',
      status: (await options.doctor.runDoctor()).overall,
    }));
  }
};
