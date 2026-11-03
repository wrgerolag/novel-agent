/**
 * 自动补配本机嵌入模型（桌面版「不用填 Key」的后半段）。
 *
 * 全程假 fetch：这里要钉住的是**三条规矩**——已有配置不动、服务没就绪不写、
 * 写出去的那条不带 key 字段；真连线的事实在 desktop-runtime 与集成测试那边验。
 */
import { describe, expect, it } from 'vitest';
import type { LocalChatModel, LocalRerankStatus, LocalVectorStatus, LocalWriterStatus } from '@novel/desktop-runtime';
import {
  ensureLocalChatConfigs,
  ensureLocalVectorConfigs,
  planRerankSeed,
  planVectorSeed,
  planWriterSeed,
  type ExistingModelRow,
} from './local-vector';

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

function rerank(overrides: Partial<LocalRerankStatus> = {}): LocalRerankStatus {
  return {
    state: 'ready',
    provider: 'tei',
    model: 'BAAI/bge-reranker-v2-m3',
    baseUrl: 'http://127.0.0.1:8090',
    pythonExe: 'C:/py/python.exe',
    startedByUs: true,
    pid: 4242,
    note: '重排服务已就绪',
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

describe('重排这条（服务起了但库里没行，生成期照样不会用它）', () => {
  it('纯决策：已有 rerank 行 → reuse；服务没就绪 → skip；都没有 → seed 带候选数与超时', () => {
    expect(
      planRerankSeed(rerank(), [{ id: 'r1', kind: 'rerank', modelName: 'x', baseUrl: 'http://127.0.0.1:8090' }]).kind,
    ).toBe('reuse');
    expect(planRerankSeed(rerank({ state: 'deps_missing', note: '缺依赖' }), NONE)).toEqual({
      kind: 'skip',
      reason: '缺依赖',
    });
    const plan = planRerankSeed(rerank(), NONE);
    expect(plan.kind).toBe('seed');
    if (plan.kind !== 'seed') return;
    expect(plan.payload).toMatchObject({
      kind: 'rerank',
      provider: 'tei',
      modelName: 'BAAI/bge-reranker-v2-m3',
      baseUrl: 'http://127.0.0.1:8090',
      capabilities: { candidateLimit: 50, timeout_ms: 120_000 },
    });
    expect('key' in plan.payload).toBe(false);
  });

  it('两条一起落库：只读一次列表，嵌入与重排各写一行并各自探活', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      rerank: rerank(),
      log: () => undefined,
      fetchImpl: fakeFetch(
        {
          'GET /api/v1/models': { code: 0, data: { items: [] } },
          'POST /api/v1/models': { code: 0, data: { id: 'gen-1' } },
          'POST /api/v1/models/gen-1/test': { code: 0, data: { ok: true, latencyMs: 193 } },
        },
        calls,
      ),
    });
    expect(report.action).toBe('seed');
    expect(report.rerankAction).toBe('seed');
    expect(report.rerankNote).toContain('重排');
    expect(calls.filter((call) => call.method === 'POST' && call.url.endsWith('/models'))).toHaveLength(2);
    // 列表只读一次：两条补配共用同一份「库里已有什么」快照，各判各的、互不依赖
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
  });

  it('库里已有嵌入但缺重排：只补重排那一条，嵌入一个字都不碰', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      rerank: rerank(),
      log: () => undefined,
      fetchImpl: fakeFetch(
        {
          'GET /api/v1/models': {
            code: 0,
            data: { items: [{ id: 'e1', kind: 'embedding', modelName: 'qwen3-embedding:4b', baseUrl: 'http://127.0.0.1:11434/v1' }] },
          },
          'POST /api/v1/models': { code: 0, data: { id: 'r-1' } },
          'POST /api/v1/models/r-1/test': { code: 0, data: { ok: true, latencyMs: 88 } },
        },
        calls,
      ),
    });
    expect(report.action).toBe('reuse');
    expect(report.note).toContain('不覆盖');
    expect(report.rerankAction).toBe('seed');
    expect(report.rerankModelId).toBe('r-1');
    const posted = calls.find((call) => call.method === 'POST' && call.url.endsWith('/models'));
    expect(JSON.parse(posted?.body ?? '{}').kind).toBe('rerank');
  });

  it('重排服务没起来：一条都不写（写了就是配出一条永远测不通的行）', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      rerank: rerank({ state: 'weights_missing', note: '缺权重' }),
      log: () => undefined,
      fetchImpl: fakeFetch({ 'GET /api/v1/models': { code: 0, data: { items: [] } } }, calls),
    });
    expect(report.action).toBe('seed');
    expect(report.rerankAction).toBe('skip');
    expect(report.rerankNote).toBe('缺权重');
    expect(calls.filter((call) => call.method === 'POST' && call.url.endsWith('/models'))).toHaveLength(1);
  });

  it('没传 rerank 时报告里不带那三个字段（浏览器/老调用方的形状不变）', async () => {
    const calls: Call[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:7801',
      status: status(),
      log: () => undefined,
      fetchImpl: fakeFetch(
        {
          'GET /api/v1/models': { code: 0, data: { items: [] } },
          'POST /api/v1/models': { code: 0, data: { id: 'only-1' } },
          'POST /api/v1/models/only-1/test': { code: 0, data: { ok: true, latencyMs: 10 } },
        },
        calls,
      ),
    });
    expect('rerankAction' in report).toBe(false);
    expect('rerankNote' in report).toBe(false);
  });
});

describe('本机主笔这条：已有 chat 配置绝不被覆盖', () => {
  const writerStatus = (overrides: Partial<LocalWriterStatus> = {}): LocalWriterStatus => ({
    provider: 'llamacpp',
    model: 'local-writer',
    baseUrl: 'http://127.0.0.1:8137/v1',
    state: 'ready',
    exePath: 'D:/models/llama-vulkan/llama-server.exe',
    modelPath: 'D:/models/llm/writer.gguf',
    startedByUs: true,
    pid: 1234,
    note: '就绪',
    ...overrides,
  });

  it('库里已有任意 chat 行 → reuse，哪怕它指向云端', () => {
    const plan = planWriterSeed(writerStatus(), [
      { id: 'm1', kind: 'chat', modelName: 'glm-5.3', baseUrl: 'https://api.zhipu.ai/v1' },
    ]);
    if (plan.kind !== 'reuse') throw new Error(`应复用已有配置，实际 ${plan.kind}`);
    expect(plan.reason).toContain('glm-5.3');
  });

  it('服务没就绪 → skip，文案用服务自己的结论', () => {
    const plan = planWriterSeed(writerStatus({ state: 'not_configured', note: '需要设 NOVEL_LLAMA_MODEL' }), []);
    if (plan.kind !== 'skip') throw new Error(`应跳过，实际 ${plan.kind}`);
    expect(plan.reason).toContain('NOVEL_LLAMA_MODEL');
  });

  it('就绪且没有 chat 行 → 写出带窗口与超时的 chat 配置', () => {
    const plan = planWriterSeed(writerStatus(), []);
    expect(plan.kind).toBe('seed');
    if (plan.kind !== 'seed') return;
    expect(plan.payload.kind).toBe('chat');
    expect(plan.payload.capabilities).toEqual({
      stream: true,
      context_window: 24_576,
      timeout_ms: 1_800_000,
      json_schema: false,
      estimated_ram_mb: 20_000,
      local: {
        runtime: 'llamacpp',
        artifactId: writerStatus().model,
        displayName: writerStatus().model,
        estimatedRamMb: 20_000,
        contextWindow: 24_576,
        cpuMoe: false,
      },
    });
  });

  it('落库走同一份 POST /models 契约，且报告里有 writer 三项', async () => {
    const calls: string[] = [];
    const report = await ensureLocalVectorConfigs({
      apiBase: 'http://127.0.0.1:3000',
      status: status({ state: 'skip-me' as never }),
      writer: writerStatus(),
      fetchImpl: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.endsWith('/models') && init?.method === 'POST') {
          return new Response(JSON.stringify({ data: { id: 'w-1' } }), { status: 201 });
        }
        if (url.endsWith('/models') ) {
          return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { ok: true, latencyMs: 12 } }), { status: 200 });
      },
      log: () => undefined,
    });
    expect(calls.some((line) => line === 'POST http://127.0.0.1:3000/api/v1/models')).toBe(true);
    expect(report.writerAction).toBe('seed');
    expect(report.writerModelId).toBe('w-1');
    expect(report.writerNote).toContain('主笔');
  });
});

describe('ensureLocalChatConfigs', () => {
  const model: LocalChatModel = {
    artifactId: 'writer-a',
    displayName: 'Qwen3.6 35B A3B',
    path: 'D:/models/writer-a.gguf',
    fileName: 'writer-a.gguf',
    sizeBytes: 16 * 1024 * 1024 * 1024,
    contextWindow: 24_576,
    estimatedRamMb: 20_000,
    jsonSchema: false,
    cpuMoe: true,
    qualityScore: 95,
    qualityLabel: '旗舰',
    qualityNote: '本机实测',
    censorship: 'uncensored',
    compatible: true,
    compatibilityNote: '',
    note: 'Q3_K_XL',
  };

  it('登记本机模型时保留用户已声明的 json_schema=true，并写 local 描述', async () => {
    let posted: Record<string, unknown> | null = null;
    const reports = await ensureLocalChatConfigs({
      apiBase: 'http://127.0.0.1:3000',
      catalog: [model],
      fetchImpl: async (url, init) => {
        if (url.endsWith('/models') && init?.method !== 'POST') {
          return new Response(
            JSON.stringify({
              data: {
                items: [
                  {
                    id: 'old-chat',
                    provider: 'llamacpp',
                    kind: 'chat',
                    modelName: 'writer-a',
                    capabilities: { json_schema: true, local: { jsonSchema: true } },
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        posted = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ data: { id: 'chat-1' } }), { status: 201 });
      },
      log: () => undefined,
    });
    expect(reports[0]?.modelId).toBe('chat-1');
    const capabilities = (posted?.['capabilities'] ?? {}) as Record<string, unknown>;
    expect(capabilities['json_schema']).toBe(true);
    expect(capabilities['stream']).toBe(true);
    expect(capabilities['context_window']).toBe(24_576);
    const local = capabilities['local'] as Record<string, unknown>;
    expect(local['artifactId']).toBe('writer-a');
    expect(local['cpuMoe']).toBe(true);
    expect(local['jsonSchema']).toBe(true);
  });
});
