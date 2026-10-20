/**
 * `/ops/reconcile` 契约测试（接口 56）：POST 触发对账、GET 返回上次报告 + 当前不变式、
 * PG 不可用返回 503 E_DB_UNAVAILABLE。
 *
 * 用 Fastify inject（不监听端口），OpsRuntime 注入假实现——这里验的是**契约形状与状态码**，
 * 对账算法的正确性在 storage 的集成测试里验。
 */
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { InvariantReport, ReconcileReport } from '@novel/storage';
import { OpsDbUnavailableError, type OpsRuntime } from '../ops/runtime';
import { opsRoutes } from './ops.route';

const invariants: InvariantReport = {
  pass: true,
  at: '2026-10-20T00:00:00.000Z',
  checks: [
    { id: 'I1', pass: true, detail: 'ok' },
    { id: 'I2', pass: true, detail: 'ok' },
    { id: 'I3', pass: true, detail: 'ok' },
    { id: 'I4', pass: true, detail: 'ok' },
    { id: 'I5', pass: true, detail: 'ok' },
  ],
};

function report(mode: 'boot' | 'tick' = 'tick'): ReconcileReport {
  return {
    mode,
    scope: 'queue',
    repaired: 2,
    drifted: 3,
    details: [{ step: 'c/rebuild_wake', action: 'rebuild', drifted: 3, repaired: 2 }],
    invariants,
    queueBackend: 'redis',
    at: '2026-10-20T00:00:00.000Z',
  };
}

function makeRuntime(overrides: Partial<OpsRuntime> = {}): OpsRuntime {
  let last: ReconcileReport | null = null;
  return {
    async reconcile(request = {}) {
      last = report(request.mode ?? 'tick');
      return last;
    },
    lastReport: () => last,
    invariants: async () => invariants,
    dispose: async () => undefined,
    ...overrides,
  };
}

async function buildApp(runtime: OpsRuntime) {
  const app = Fastify({ logger: false });
  await app.register(opsRoutes, { ops: runtime });
  return app;
}

describe('POST /ops/reconcile', () => {
  it('默认 tick，返回 {repaired, drifted, details, invariants}', async () => {
    const app = await buildApp(makeRuntime());
    const response = await app.inject({ method: 'POST', url: '/ops/reconcile', payload: {} });
    expect(response.statusCode).toBe(200);
    const body = response.json() as ReconcileReport;
    expect(body.mode).toBe('tick');
    expect(body.repaired).toBe(2);
    expect(body.drifted).toBe(3);
    expect(body.details[0]?.step).toBe('c/rebuild_wake');
    expect(body.invariants.checks).toHaveLength(5);
    await app.close();
  });

  it('可指定 mode=boot（启动期复位口径）与 scope=all', async () => {
    const app = await buildApp(makeRuntime());
    const response = await app.inject({
      method: 'POST',
      url: '/ops/reconcile',
      payload: { mode: 'boot', scope: 'all' },
    });
    expect((response.json() as ReconcileReport).mode).toBe('boot');
    await app.close();
  });

  it('非法 body 字段被忽略（不会 500）', async () => {
    const app = await buildApp(makeRuntime());
    const response = await app.inject({
      method: 'POST',
      url: '/ops/reconcile',
      payload: { mode: 'nonsense', scope: 42 },
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as ReconcileReport).mode).toBe('tick');
    await app.close();
  });

  it('PG 不可用 → 503 E_DB_UNAVAILABLE + retryAfter', async () => {
    const app = await buildApp(
      makeRuntime({
        reconcile: async () => {
          throw new OpsDbUnavailableError();
        },
      }),
    );
    const response = await app.inject({ method: 'POST', url: '/ops/reconcile', payload: {} });
    expect(response.statusCode).toBe(503);
    const body = response.json() as { error: { code: string; retryAfter: number } };
    expect(body.error.code).toBe('E_DB_UNAVAILABLE');
    expect(body.error.retryAfter).toBe(2);
    await app.close();
  });
});

describe('GET /ops/reconcile', () => {
  it('未跑过对账时 last=null，但仍返回当前不变式', async () => {
    const app = await buildApp(makeRuntime());
    const response = await app.inject({ method: 'GET', url: '/ops/reconcile' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { last: ReconcileReport | null; invariants: InvariantReport };
    expect(body.last).toBeNull();
    expect(body.invariants.pass).toBe(true);
    await app.close();
  });

  it('跑过之后能取到上次报告', async () => {
    const runtime = makeRuntime();
    const app = await buildApp(runtime);
    await app.inject({ method: 'POST', url: '/ops/reconcile', payload: {} });
    const response = await app.inject({ method: 'GET', url: '/ops/reconcile' });
    const body = response.json() as { last: ReconcileReport | null };
    expect(body.last?.mode).toBe('tick');
    await app.close();
  });

  it('PG 不可用 → 503', async () => {
    const app = await buildApp(
      makeRuntime({
        invariants: async () => {
          throw new OpsDbUnavailableError();
        },
      }),
    );
    const response = await app.inject({ method: 'GET', url: '/ops/reconcile' });
    expect(response.statusCode).toBe(503);
    await app.close();
  });
});
