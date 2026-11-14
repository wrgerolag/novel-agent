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
      // D2 每作品基线：读状态 + 重建
      ['GET', '/api/v1/works/:id/style-baseline'],
      ['POST', '/api/v1/works/:id/style-baseline/rebuild'],
      // D4 角色声音卡：读 + 重建
      ['GET', '/api/v1/works/:id/voice-prints'],
      ['POST', '/api/v1/works/:id/voice-prints/rebuild'],
      // S-04 盲评：取配对 + 提交判断 + 报告
      ['GET', '/api/v1/works/:id/blind-review'],
      ['POST', '/api/v1/works/:id/blind-review/ratings'],
      ['GET', '/api/v1/works/:id/blind-review/report'],
      // D7 叙事多样性
      ['GET', '/api/v1/works/:id/narrative-diversity'],
      // D3 个人词表：回炼 / 列表 / 裁决
      ['GET', '/api/v1/works/:id/style-lexicon'],
      ['POST', '/api/v1/works/:id/style-lexicon/propose'],
      ['POST', '/api/v1/works/:id/style-lexicon/confirm'],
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

  it('#77–#80 大纲查资料路由与提供商配置路由已注册（FR-24 / ADR-25）', () => {
    for (const [method, url] of [
      ['POST', '/api/v1/works/:id/research'],
      ['GET', '/api/v1/works/:id/research'],
      ['POST', '/api/v1/research-batches/:id/items-decide'],
      ['POST', '/api/v1/research-batches/:id/adopt'],
      ['GET', '/api/v1/settings/research-providers'],
      ['PUT', '/api/v1/settings/research-providers'],
      ['POST', '/api/v1/settings/research-providers/test'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });

  it('批量生成、批量定稿与章纲补齐路由已注册（FR-06.8 + FR-04.11）', () => {
    for (const [method, url] of [
      ['POST', '/api/v1/works/:id/chapters/batch-generations'],
      ['POST', '/api/v1/chapters/adopt-batch'],
      ['POST', '/api/v1/works/:id/chapters/materialize'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });

  it('本章发送清单路由已注册（#68，架构 §8.1 manifest 即发送清单）', () => {
    expect(app.hasRoute({ method: 'GET', url: '/api/v1/chapters/:id/context' })).toBe(true);
  });

  it('作品状态机的动作端点已注册（PRD §9.2：确认档案 / 标记完成 / 重新打开）', () => {
    for (const [method, url] of [
      ['POST', '/api/v1/archives/:id/confirm'],
      ['POST', '/api/v1/works/:id/complete'],
      ['POST', '/api/v1/works/:id/reopen'],
      ['POST', '/api/v1/works/:id/archive'],
      ['POST', '/api/v1/works/:id/restore'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });

  it('FR-09 版本清单 / 单版本正文 / 回退三条路由已注册（后端早就有，这轮补的是界面）', () => {
    for (const [method, url] of [
      ['GET', '/api/v1/chapters/:id/versions'],
      ['GET', '/api/v1/versions/:id'],
      ['POST', '/api/v1/chapters/:id/rollback'],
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

  it('参考书推荐与画像进度路由已注册（0052 书籍画像推荐层）', () => {
    for (const [method, url] of [
      ['POST', '/api/v1/works/:id/refs/recommend'],
      ['GET', '/api/v1/refs/profile-status'],
    ] as const) {
      expect(app.hasRoute({ method: method as 'GET', url })).toBe(true);
    }
  });
});
