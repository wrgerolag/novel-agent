// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopInfo, DesktopModelApplyResult } from '@novel/shared-types';

import { ModelSlotsPanel, WriterSamplingPanel } from './ModelSlotsPanel';

let root: Root | null = null;
let container: HTMLElement;

const models = [
  {
    id: 'm-writer',
    mode: 'byok',
    provider: 'llamacpp',
    kind: 'chat',
    modelName: 'writer-a',
    baseUrl: 'http://127.0.0.1:8137/v1',
    keyLast4: null,
    hasKey: false,
    capabilities: {
      stream: true,
      json_schema: false,
      local: {
        runtime: 'llamacpp',
        artifactId: 'writer-a',
        displayName: 'Qwen3.6 35B A3B',
        qualityScore: 95,
        qualityLabel: '旗舰',
        qualityNote: '本机实测',
        censorship: 'uncensored',
        compatible: true,
        compatibilityNote: '',
      },
    },
    status: 'unverified',
    priority: 0,
  },
  {
    id: 'm-auditor',
    mode: 'byok',
    provider: 'deepseek',
    kind: 'chat',
    modelName: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    keyLast4: '1234',
    hasKey: true,
    capabilities: { stream: true, json_schema: true },
    status: 'verified',
    priority: 0,
  },
  {
    id: 'm-embed',
    mode: 'byok',
    provider: 'ollama',
    kind: 'embedding',
    modelName: 'qwen3-embedding:4b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    keyLast4: null,
    hasKey: false,
    capabilities: { embedding_dim: 2560, local: { runtime: 'ollama' } },
    status: 'verified',
    priority: 0,
  },
  {
    id: 'm-rerank',
    mode: 'byok',
    provider: 'tei',
    kind: 'rerank',
    modelName: 'BAAI/bge-reranker-v2-m3',
    baseUrl: 'http://127.0.0.1:8090',
    keyLast4: null,
    hasKey: false,
    capabilities: { local: { runtime: 'python-tei' } },
    status: 'verified',
    priority: 0,
  },
  {
    id: 'm-writer-low',
    mode: 'byok',
    provider: 'llamacpp',
    kind: 'chat',
    modelName: 'writer-low',
    baseUrl: 'http://127.0.0.1:8137/v1',
    keyLast4: null,
    hasKey: false,
    capabilities: {
      stream: true,
      json_schema: false,
      local: {
        runtime: 'llamacpp',
        artifactId: 'writer-low',
        displayName: 'Qwen3.5 9B',
        qualityScore: 70,
        qualityLabel: '轻量',
        qualityNote: '9B 快速档',
        censorship: 'censored',
        compatible: true,
        compatibilityNote: '',
      },
    },
    status: 'unverified',
    priority: 0,
  },
] as const;

const slotView = (
  model: (typeof models)[number],
  local: boolean,
  requiredCapabilities: readonly string[],
  missingCapabilities: readonly string[] = [],
) => ({
  id: model.id,
  mode: model.mode,
  provider: model.provider,
  kind: model.kind,
  modelName: model.modelName,
  baseUrl: model.baseUrl,
  capabilities: model.capabilities,
  status: model.status,
  local,
  requiredCapabilities,
  missingCapabilities,
  ready: missingCapabilities.length === 0,
});

const slots = {
  writer: slotView(models[0], true, ['stream']),
  auditor: slotView(models[1], false, ['json_schema']),
  memory: null,
  embedding: slotView(models[2], true, []),
  rerank: slotView(models[3], true, []),
};

const info: DesktopInfo = {
  appVersion: '0.1.0',
  databaseSource: 'external',
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  database: 'novel_agent',
  serverVersion: '16.10',
  dataDirectory: 'C:/pgdata',
  dataRoot: 'C:/Users/x/AppData/Local/novel-agent',
  backendRunning: true,
  closeAction: 'tray',
  shortcut: 'CommandOrControl+Alt+N',
  passwordSaved: true,
  localModels: [
    {
      artifactId: 'writer-a',
      displayName: 'Qwen3.6 35B A3B',
      path: 'D:/models/writer-a.gguf',
      sizeBytes: 16 * 1024 * 1024 * 1024,
      contextWindow: 24576,
      estimatedRamMb: 20000,
      jsonSchema: false,
      qualityScore: 95,
      qualityLabel: '旗舰',
      qualityNote: '本机实测',
      censorship: 'uncensored',
      compatible: true,
      compatibilityNote: '',
      note: 'Q3_K_XL',
    },
    {
      artifactId: 'writer-low',
      displayName: 'Qwen3.5 9B',
      path: 'D:/models/writer-low.gguf',
      sizeBytes: 5 * 1024 * 1024 * 1024,
      contextWindow: 24576,
      estimatedRamMb: 8000,
      jsonSchema: false,
      qualityScore: 70,
      qualityLabel: '轻量',
      qualityNote: '9B 快速档',
      censorship: 'censored',
      compatible: true,
      compatibilityNote: '',
      note: 'Q4_K_M',
    },
  ],
  modelRuntimes: [
    {
      key: 'llamacpp:writer-a',
      kind: 'local-chat',
      model: 'Qwen3.6 35B A3B',
      baseUrl: 'http://127.0.0.1:8137/v1',
      state: 'ready',
      owned: true,
      pid: 4321,
      note: '本机主笔已就绪',
      startedAt: null,
    },
  ],
  modelRuntimeBusy: false,
};

const applyModelSelection = vi.fn(async (): Promise<DesktopModelApplyResult> => ({
  ok: true,
  message: '模型编制已生效。',
  runtimes: info.modelRuntimes ?? [],
  conflicts: [],
}));

function jsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ code: 0, data, message: 'ok' }),
    text: async () => JSON.stringify({ code: 0, data, message: 'ok' }),
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/model-slots')) return jsonResponse({ slots });
    if (url.endsWith('/models')) return jsonResponse({ items: models });
    return jsonResponse({});
  }));
  (globalThis as { novelDesktop?: unknown }).novelDesktop = {
    closeWindow: vi.fn(),
    quitApp: vi.fn(),
    getInfo: async () => info,
    saveDatabase: async () => null,
    setPreferences: async () => null,
    applyModelSelection,
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container.remove();
  delete (globalThis as { novelDesktop?: unknown }).novelDesktop;
  vi.unstubAllGlobals();
});

async function renderPanel(): Promise<void> {
  await act(async () => {
    root?.render(<ModelSlotsPanel />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ModelSlotsPanel', () => {
  it('显示本机/云端分组，并把五个槽位提交给桌面桥', async () => {
    await renderPanel();
    const text = container.textContent ?? '';
    expect(text).toContain('Qwen3.6 35B A3B');
    expect(text).toContain('本机 · 运行中');
    expect(text).toContain('预计占用');
    const writer = document.getElementById('model-slot-writer') as HTMLSelectElement;
    expect(writer.value).toBe('m-writer');
    const localOptions = Array.from(
      writer.querySelectorAll('optgroup[label="本机模型"] option'),
    );
    expect(localOptions).toHaveLength(2);
    expect(localOptions[0]?.textContent).toContain('Qwen3.6 35B A3B');
    expect(localOptions[0]?.textContent).toContain('质量 95');
    expect(localOptions[0]?.textContent).toContain('无审查');
    expect(localOptions[1]?.textContent).toContain('Qwen3.5 9B');
    expect(localOptions[1]?.textContent).toContain('有审查');
    const apply = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('应用模型编制'),
    );
    expect(apply).toBeDefined();
    await act(async () => {
      apply?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(applyModelSelection).toHaveBeenCalledWith({
      writer: 'm-writer',
      auditor: 'm-auditor',
      memory: null,
      embedding: 'm-embed',
      rerank: 'm-rerank',
    });
    expect(container.textContent).toContain('模型编制已生效');
  });
});

describe('WriterSamplingPanel 主笔采样参数', () => {
  const writerRoute = {
    taskType: 'writer',
    label: '主笔',
    primaryModelId: 'm-writer',
    primary: null,
    fallbackModelIds: ['m-auditor'],
    fallbacks: [],
    params: { top_p: 0.9, think: 'off' },
    configured: true,
  };

  async function setInput(id: string, value: string): Promise<void> {
    const input = container.querySelector<HTMLInputElement>(`#${id}`);
    if (input === null) throw new Error(`找不到输入框：${id}`);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    await act(async () => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function save(): Promise<void> {
    const button = container.querySelector<HTMLButtonElement>('[data-testid="writer-sampling-save"]');
    if (button === undefined || button === null) throw new Error('找不到保存按钮');
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('回显 writer 路由参数；越界 top_p 拦截不发请求；合法保存带回原主备模型', async () => {
    const puts: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/models/routes') && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ ...writerRoute, params: (JSON.parse(String(init.body ?? '{}')) as { params?: unknown }).params });
      }
      if (String(url).includes('/models/routes')) return jsonResponse({ items: [writerRoute] });
      return jsonResponse({});
    }));
    await act(async () => {
      root?.render(<WriterSamplingPanel />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector<HTMLInputElement>('#writer-top-p')?.value).toBe('0.9');
    expect(container.querySelector<HTMLSelectElement>('#writer-think')?.value).toBe('off');

    await setInput('writer-top-p', '1.5');
    await save();
    expect(puts).toHaveLength(0);
    expect(container.textContent).toContain('top_p 必须在');

    await setInput('writer-top-p', '0.8');
    await save();
    expect(puts[0]).toMatchObject({
      taskType: 'writer',
      primaryModelId: 'm-writer',
      fallbackModelIds: ['m-auditor'],
      params: { top_p: 0.8, think: 'off' },
    });
    expect(container.textContent).toContain('从下一章生成开始生效');
  });

  it('重复惩罚越界与 seed 非整数各自拦截', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ items: [writerRoute] })));
    await act(async () => {
      root?.render(<WriterSamplingPanel />);
      await Promise.resolve();
      await Promise.resolve();
    });
    await setInput('writer-repeat-penalty', '0.5');
    await save();
    expect(container.textContent).toContain('重复惩罚必须在');
    await setInput('writer-repeat-penalty', '');
    await setInput('writer-seed', '1.5');
    await save();
    expect(container.textContent).toContain('seed 必须是');
  });
});
