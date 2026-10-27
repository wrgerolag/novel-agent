/**
 * 自动补配本机嵌入模型（桌面版「不用填 Key」的后半段）。
 *
 * 全程假 fetch：这里要钉住的是**三条规矩**——已有配置不动、服务没就绪不写、
 * 写出去的那条不带 key 字段；真连线的事实在 desktop-runtime 与集成测试那边验。
 */
import { describe, expect, it } from 'vitest';
import type { LocalVectorStatus } from '@novel/desktop-runtime';
import { ensureLocalVectorConfigs, planVectorSeed, type ExistingModelRow } from './local-vector';

function status(overrides: Partial<LocalVectorStatus> = {}): LocalVectorStatus {
  return {
    state: 'ready',
    provider: 'ollama',
    model: 'qwen3-embedding:4b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    exe: 'C:/ollama.exe',
    models: ['qwen3-embedding:4b'],
    note: '就绪',
    ...overrides,
  };
}

const NONE: ExistingModelRow[] = [];

describe('planVectorSeed 的三条规矩', () => {
  it('库里已有嵌入配置 → 一律 reuse，哪怕本机服务已就绪', () => {
    const plan = planVectorSeed(status(), [
      { id: 'm1', kind: 'chat', modelName: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' },
      { id: 'm2', kind: 'embedding', modelName: 'text-embedding-3-small', baseUrl: 'https://api.example.com/v1' },
    ]);
    expect(plan.kind).toBe('reuse');
    if (plan.kind === 'reuse') expect(plan.reason).toContain('不覆盖');
  });

  it('本机服务没就绪 → skip，什么都不写（写坏一行比不写更糟：那会让人以为向量在跑）', () => {
    expect(planVectorSeed(status({ state: 'not_installed' }), NONE).kind).toBe('skip');
    expect(planVectorSeed(status({ state: 'model_missing', note: '缺模型' }), NONE)).toEqual({
      kind: 'skip',
      reason: '缺模型',
    });
  });

  it('就绪且一条都没有 → seed，且载荷里没有 key（本机服务没有鉴权）', () => {
    const plan = planVectorSeed(status(), NONE);
    expect(plan.kind).toBe('seed');
    if (plan.kind !== 'seed') return;
    expect(plan.payload).toMatchObject({
      kind: 'embedding',
      provider: 'ollama',
      modelName: 'qwen3-embedding:4b',
      baseUrl: 'http://127.0.0.1:11434/v1',
      capabilities: { embedding_dim: 2560, timeout_ms: 300_000 },
    });
    expect('key' in plan.payload).toBe(false);
  });
});

interface Call {
  url: string;
  method: string;
  body?: string;
}

/**
 * 按「METHOD + 路径」查响应；查不到就回 500——
 * 「探活失败」那条用例靠的就是没给探活响应，而不是让桩自己抛异常。
 */
function fakeFetch(responses: Record<string, unknown>, calls: Call[]) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    const preset = responses[`${method} ${new URL(url).pathname}`];
    if (preset === undefined) {
      return new Response(JSON.stringify({ code: 'E_INTERNAL', message: `桩没有配这条响应：${url}` }), { status: 500 });
    }
    return new Response(JSON.stringify(preset), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

describe('ensureLocalVectorConfigs 的落库与失败面', () => {
  it('空库 + 就绪：写入一条无 Key 配置并探活，笔记里带上耗时', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      log: () => undefined,
      fetchImpl: fakeFetch(
        {
          'GET /api/v1/models': { code: 0, data: { items: [] } },
          'POST /api/v1/models': { code: 0, data: { id: 'new-1' } },
          'POST /api/v1/models/new-1/test': { code: 0, data: { ok: true, latencyMs: 193 } },
        },
        calls,
      ),
    });
    expect(report.action).toBe('seed');
    expect(report.modelId).toBe('new-1');
    expect(report.latencyMs).toBe(193);
    expect(report.note).toContain('无 Key');
    const post = calls.find((call) => call.method === 'POST' && call.url.endsWith('/models'));
    expect(JSON.parse(post?.body ?? '{}')).not.toHaveProperty('key');
  });

  it('已有嵌入配置：只读一次列表，一个写请求都不发', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      log: () => undefined,
      fetchImpl: fakeFetch(
        {
          'GET /api/v1/models': {
            code: 0,
            data: { items: [{ id: 'm1', kind: 'embedding', modelName: 'x', baseUrl: 'http://127.0.0.1:11434/v1' }] },
          },
        },
        calls,
      ),
    });
    expect(report.action).toBe('reuse');
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('服务没就绪：不碰库（连写都不写，读也不必读）', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status({ state: 'model_missing', note: '缺模型' }),
      log: () => undefined,
      fetchImpl: fakeFetch({ 'GET /api/v1/models': { code: 0, data: { items: [] } } }, calls),
    });
    expect(report.action).toBe('skip');
    expect(report.note).toBe('缺模型');
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('配置写成功但探活失败：留着那一行并如实说失败（状态转 failed，不谎报 ready）', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      log: () => undefined,
      fetchImpl: fakeFetch(
        {
          'GET /api/v1/models': { code: 0, data: { items: [] } },
          'POST /api/v1/models': { code: 0, data: { id: 'new-2' } },
        },
        calls,
      ),
    });
    expect(report.state).toBe('failed');
    expect(report.modelId).toBe('new-2');
    expect(report.note).toContain('探活失败');
  });

  it('读不到模型列表：整步跳过，不动库', async () => {
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      log: () => undefined,
      fetchImpl: async () => {
        throw new Error('服务还没起来');
      },
    });
    expect(report.action).toBe('skip');
    expect(report.note).toContain('读取模型列表失败');
  });
});
