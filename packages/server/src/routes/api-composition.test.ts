/**
 * /api/v1 三个插件同前缀组合冒烟。
 *
 * 回归：api-01/02/03 分别各自注册 notFoundHandler 会在 Fastify 启动时报
 * `Method 'ACL' already declared for route '/api/v1/*'`；该错误只在 main
 * 同时挂载三组路由时出现，单插件测试覆盖不到。
 */
'use strict';

import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiRoutes } from './api.route';
import { chapterRoutes } from './chapter.route';
import { transferRoutes } from './transfer.route';
import type { AuthoringRuntime } from '../authoring/runtime';
import type { ChapterRuntime } from '../chapter/runtime';
import type { TransferRuntime } from '../transfer/runtime';
import { createLogger } from '../logger';

const logger = createLogger('api-composition-test', 'error');

describe('API 插件组合', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(apiRoutes, {
      prefix: '/api/v1',
      runtime: {} as AuthoringRuntime,
      logger,
    });
    await app.register(chapterRoutes, {
      prefix: '/api/v1',
      runtime: {} as ChapterRuntime,
      logger,
    });
    await app.register(transferRoutes, {
      prefix: '/api/v1',
      runtime: {} as TransferRuntime,
      logger,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('三组路由同前缀可同时启动，未知路径返回统一 404 封套', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/not-a-route' });
    expect(response.statusCode).toBe(404);
    const body = JSON.parse(response.body) as { code: string; requestId: string };
    expect(body.code).toBe('E_NOT_FOUND');
    expect(typeof body.requestId).toBe('string');
  });

  it('#62/#63 文风风险路由已注册（只验挂载，业务由真库测试覆盖）', () => {
    // 用 hasRoute 而不是匹配 printRoutes 文本：路由树会按前缀折叠，子串断言不稳。
    for (const [method, url] of [
      ['POST', '/api/v1/chapters/:id/ai-style'],
      ['GET', '/api/v1/chapters/:id/ai-style'],
      ['GET', '/api/v1/works/:id/style-findings'],
      ['GET', '/api/v1/works/:id/ai-style-trend'],
      ['POST', '/api/v1/style-findings/:id/feedback'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });

  it('#44 改纲提案路由已注册（L-20 裁决为接线，别再让它悬空回文档里）', () => {
    for (const [method, url] of [
      ['GET', '/api/v1/works/:id/outline-changes'],
      ['POST', '/api/v1/works/:id/outline-changes'],
      ['POST', '/api/v1/outline-changes/:id/decide'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });

  it('大纲候选路由已注册（参考书 + 提示词 → N 份候选 → 采用）', () => {
    for (const [method, url] of [
      ['POST', '/api/v1/works/:id/outline-candidates'],
      ['GET', '/api/v1/works/:id/outline-candidates'],
      ['POST', '/api/v1/outline-candidate-batches/:id/select'],
      ['POST', '/api/v1/outline-candidate-batches/:id/discard'],
      ['POST', '/api/v1/outlines/:id/refine'],
      ['GET', '/api/v1/outlines/:id/refinements'],
      ['POST', '/api/v1/outlines/:id/expand'],
      ['GET', '/api/v1/outlines/:id/expansions'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });

  it('素材池路由已注册（作品侧清单与挂载 + 全库总览 GET /refs）', () => {
    for (const [method, url] of [
      ['GET', '/api/v1/works/:id/ref-library'],
      ['POST', '/api/v1/works/:id/refs/attach'],
      ['POST', '/api/v1/works/:id/refs/:refId/detach'],
      ['GET', '/api/v1/refs'],
      ['GET', '/api/v1/refs/:id/chapters'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });
});
