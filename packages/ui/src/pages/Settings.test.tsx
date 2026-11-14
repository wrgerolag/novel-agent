// @vitest-environment jsdom
/**
 * S1-UI-05：双模型测试/Key 后 4 位；11 本拦截/6 本提示；提示词版本库保存；发送内容清单。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CONTEXT_SEGMENT_KINDS } from '@novel/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

let root: Root | null = null;
let container: HTMLElement;
let globalSettings: Record<string, unknown>;
let workSettings = {
  workId: 'w1',
  refCount: 3,
  imitationStrength: 'medium',
  autonomyMode: 'auto_after_outline',
  autoRevise: true,
  embeddingMode: 'remote',
};
const settingsPuts: Record<string, unknown>[] = [];
let promptVersionPosts = 0;
/** 提示词模板 fixture：既要当响应体（松散字段），又要在 mock 里就地追加版本。 */
interface PromptTemplateFixture extends Record<string, unknown> {
  versions: Record<string, unknown>[];
  currentVersionId?: string;
  currentVersion?: Record<string, unknown>;
}

const promptTemplate: PromptTemplateFixture = {
  id: 't-L1',
  layer: 'L1',
  key: 'L1.system',
  name: '系统提示',
  scope: 'global',
  workId: null,
  status: 'active',
  currentVersionId: 'pv-1',
  currentVersion: {
    id: 'pv-1',
    templateId: 't-L1',
    versionNo: 1,
    content: '你是小说主笔，只写当前章节。',
    contentHash: 'h1',
    createdBy: 'seed',
    createdAt: new Date().toISOString(),
  },
  versions: [
    {
      id: 'pv-1',
      templateId: 't-L1',
      versionNo: 1,
      content: '你是小说主笔，只写当前章节。',
      contentHash: 'h1',
      createdBy: 'seed',
      createdAt: new Date().toISOString(),
    },
  ],
};
/** P0-3：L4 两个同层模板 + 一个不参与生成的 L3，用来验证按 key 选择而非按 layer 取第一条。 */
const version = (id: string, templateId: string, versionNo: number, content: string): Record<string, unknown> => ({
  id,
  templateId,
  versionNo,
  content,
  contentHash: `h-${id}`,
  createdBy: 'seed',
  createdAt: new Date().toISOString(),
});
const chapterBeatTemplate: Record<string, unknown> = {
  id: 't-L4-beat',
  layer: 'L4',
  key: 'L4.chapter_beat',
  name: '章节拍点规划（精修档）',
  scope: 'global',
  workId: null,
  status: 'active',
  currentVersionId: 'pv-beat-1',
  currentVersion: version('pv-beat-1', 't-L4-beat', 1, '只输出 JSON 数组。'),
  versions: [version('pv-beat-1', 't-L4-beat', 1, '只输出 JSON 数组。')],
  taskKind: '章节拍点规划（精修档）',
  participates: true,
  role: 'task',
  editable: true,
};
const chapterDraftTemplate: Record<string, unknown> = {
  id: 't-L4-draft',
  layer: 'L4',
  key: 'L4.chapter_draft',
  name: '章节写作任务模板',
  scope: 'global',
  workId: null,
  status: 'active',
  currentVersionId: 'pv-draft-2',
  currentVersion: version('pv-draft-2', 't-L4-draft', 2, '任务：写当前章节。'),
  versions: [
    version('pv-draft-2', 't-L4-draft', 2, '任务：写当前章节。'),
    version('pv-draft-1', 't-L4-draft', 1, '写章节。'),
  ],
  taskKind: '章节主笔 · 写作任务',
  participates: true,
  role: 'assembled',
  editable: true,
};
const retiredSampleTemplate: Record<string, unknown> = {
  id: 't-L3',
  layer: 'L3',
  key: 'L3.samples',
  name: '风格样本（few-shot）',
  scope: 'global',
  workId: null,
  status: 'active',
  currentVersionId: 'pv-l3-1',
  currentVersion: version('pv-l3-1', 't-L3', 1, '占位'),
  versions: [version('pv-l3-1', 't-L3', 1, '占位')],
  taskKind: '风格样本（已停用）',
  participates: false,
  role: 'retired',
  editable: false,
};
const promptVersionTargets: string[] = [];
const workPatches: Record<string, unknown>[] = [];
const modelTests: Record<string, unknown>[] = [];
const modelPosts: Record<string, unknown>[] = [];
let modelsStore: Record<string, unknown>[] = [];
/** 备份管理（批次 7 补漏）：账本、POST /backup 与 POST /restore 的请求记录。 */
const backupPosts: Record<string, unknown>[] = [];
const restorePosts: Record<string, unknown>[] = [];
let backupsStore: Record<string, unknown>[] = [];
/** 预算编辑（深链引导批次）：GET/PUT /works/w1/budget 的状态与请求记录。 */
let budgetStore: Record<string, unknown> | null = null;
const budgetPuts: Record<string, unknown>[] = [];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function failure(code: string, message: string, status = 400): Response {
  return new Response(JSON.stringify({ code, data: null, message }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works') {
    return json({ items: [{ id: 'w1', title: '测试作品', genre: '悬疑', status: 'writing', targetLength: 800000, wordCount: 0, chapterCount: 0, rowVersion: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }], nextCursor: null });
  }
  if (method === 'GET' && path === '/settings') return json(globalSettings);
  if (method === 'PUT' && path === '/settings') {
    if (body !== null) {
      settingsPuts.push(body);
      globalSettings = { ...globalSettings, ...body };
    }
    return json(globalSettings);
  }
  if (method === 'GET' && path === '/works/w1/settings') return json(workSettings);
  if (method === 'PATCH' && path === '/works/w1/settings') {
    if (body !== null) {
      workPatches.push(body);
      workSettings = {
        ...workSettings,
        ...(typeof body.ref_count === 'number' ? { refCount: body.ref_count } : {}),
        ...(typeof body.imitationStrength === 'string' ? { imitationStrength: body.imitationStrength } : {}),
        // 风格预设回写：UI 用保存响应回显「已生效」状态，mock 必须同样合并
        ...(body.stylePreset === null || typeof body.stylePreset === 'string' ? { stylePreset: body.stylePreset } : {}),
      };
    }
    return json({ settings: workSettings, effectiveFrom: '后续章节' });
  }
  if (method === 'GET' && path === '/works/w1/prompts') {
    return json({
      items: [promptTemplate, chapterBeatTemplate, chapterDraftTemplate, retiredSampleTemplate],
    });
  }
  if (method === 'GET' && path === '/works/w1/chapters') return json({ items: [], nextCursor: null });
  if (
    method === 'POST' &&
    path.startsWith('/prompt-templates/') &&
    path.endsWith('/versions') &&
    !path.includes('t-L1')
  ) {
    const templateId = path.split('/')[2] ?? '';
    promptVersionTargets.push(templateId);
    return json(
      { templateId, version: { id: 'pv-new', versionNo: 3, contentHash: 'h-new', createdAt: new Date().toISOString() } },
      201,
    );
  }
  if (method === 'POST' && path === '/prompt-templates/t-L1/versions') {
    promptVersionPosts += 1;
    const content = String(body?.content ?? '');
    const versionNo = promptTemplate.versions.length + 1;
    const next = {
      id: `pv-${String(versionNo)}`,
      templateId: 't-L1',
      versionNo,
      content,
      contentHash: `h${String(versionNo)}`,
      createdBy: 'user',
      createdAt: new Date().toISOString(),
    };
    promptTemplate.versions = [next, ...promptTemplate.versions];
    promptTemplate.currentVersionId = next.id;
    promptTemplate.currentVersion = next;
    return json({ templateId: 't-L1', version: next }, 201);
  }
  if (method === 'GET' && path === '/models') return json({ items: modelsStore });
  if (method === 'POST' && path === '/models') {
    if (body !== null) modelPosts.push(body);
    const kind =
      body?.kind === 'embedding' ? 'embedding' : body?.kind === 'rerank' ? 'rerank' : 'chat';
    const record = {
      id: `m-${kind}`,
      mode: 'byok',
      provider: String(body?.provider ?? 'openai-compatible'),
      kind,
      modelName: String(body?.modelName ?? ''),
      baseUrl: typeof body?.baseUrl === 'string' ? body.baseUrl : null,
      keyLast4: typeof body?.key === 'string' ? body.key.slice(-4) : null,
      hasKey: typeof body?.key === 'string',
      capabilities: body?.capabilities ?? null,
      status: 'unverified',
      priority: 0,
    };
    modelsStore = [...modelsStore.filter((item) => item.id !== record.id), record];
    return json(record, 201);
  }
  if (method === 'POST' && /^\/models\/m-(chat|embedding)\/test$/u.test(path)) {
    const id = path.split('/')[2] ?? '';
    const record = modelsStore.find((item) => item.id === id) ?? {};
    return json({ ...record, ok: true, latencyMs: 5, status: 'verified' });
  }
  if (method === 'DELETE' && /^\/models\/m-(chat|embedding)$/u.test(path)) {
    const id = path.split('/')[2] ?? '';
    modelsStore = modelsStore.filter((item) => item.id !== id);
    return json({ deleted: true });
  }
  if (method === 'POST' && path === '/models/test') {
    if (body !== null) modelTests.push(body);
    return json({
      ok: true,
      kind: typeof body?.kind === 'string' ? body.kind : 'chat',
      model: String(body?.model ?? ''),
      provider: 'fake',
      latencyMs: 12,
    });
  }
  if (method === 'GET' && path === '/backups') {
    return json({ items: backupsStore });
  }
  if (method === 'POST' && path === '/backup') {
    backupPosts.push(body ?? {});
    backupsStore = [
      {
        id: `bk-${String(backupPosts.length)}`,
        kind: String(body?.kind ?? 'manual'),
        path: '/data/backups/dump.dump',
        sizeBytes: 2048,
        schemaVersion: 2,
        encrypted: body?.encrypt === true,
        sha256: 'ab'.repeat(32),
        createdAt: '2026-10-24T09:00:00.000Z',
      },
      ...backupsStore,
    ];
    return json(backupsStore[0], 201);
  }
  if (method === 'POST' && path === '/restore') {
    restorePosts.push(body ?? {});
    if (String(body?.backupId ?? '') === '') return failure('E_VALIDATION', 'backupId 必传', 400);
    return json({ restored: true, backupId: String(body?.backupId ?? '') });
  }
  if (method === 'GET' && path === '/works/w1/budget') {
    return json(
      budgetStore ?? { hasBudget: false, limitMicro: '0', usedMicro: '0', pct: 0, level: 'ok', action: 'warn', blockNew: false, alert80Sent: false, alert100Sent: false },
    );
  }
  if (method === 'PUT' && path === '/works/w1/budget') {
    budgetPuts.push(body ?? {});
    budgetStore = {
      hasBudget: true,
      limitMicro: String(Math.round(Number(body?.limitYuan ?? 0) * 1_000_000)),
      usedMicro: '0',
      pct: 0,
      level: 'ok',
      action: body?.action === 'pause' ? 'pause' : 'warn',
      blockNew: false,
      alert80Sent: false,
      alert100Sent: false,
    };
    return json(budgetStore);
  }
  return failure('E_NOT_FOUND', `未覆盖的 mock 路由：${method} ${path}`, 404);
});

async function flush(ms = 10): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await flush(20);
  }
}

function buttonByText(text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) =>
    (item.textContent ?? '').trim() === text,
  );
  if (button === undefined) throw new Error(`找不到按钮：${text}`);
  return button;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

async function fill(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function renderSettings(): Promise<void> {
  localStorage.setItem('novel:lastWorkId', 'w1');
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  window.location.hash = '#/settings';
  await act(async () => {
    root?.render(<App />);
  });
  await flush();
  await waitFor(() => document.body.textContent?.includes('对话模型（主笔/大纲）') === true);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  globalSettings = { exfiltrationAck: false, 'backup.encrypt': false, models: {}, promptDrafts: [] };
  workSettings = {
    workId: 'w1',
    refCount: 3,
    imitationStrength: 'medium',
    autonomyMode: 'auto_after_outline',
    autoRevise: true,
    embeddingMode: 'remote',
  };
  settingsPuts.length = 0;
  promptVersionTargets.length = 0;
  workPatches.length = 0;
  modelTests.length = 0;
  modelPosts.length = 0;
  backupPosts.length = 0;
  restorePosts.length = 0;
  backupsStore = [
    {
      id: 'bk-daily',
      kind: 'daily',
      path: '/data/backups/daily-1.dump',
      sizeBytes: 1024,
      schemaVersion: 2,
      encrypted: false,
      sha256: 'cd'.repeat(32),
      createdAt: '2026-10-23T01:00:00.000Z',
    },
  ];
  modelsStore = [];
  budgetStore = null;
  budgetPuts.length = 0;
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('S1-UI-05 设置页', () => {
  it('深链 #/settings/params 直达创作参数；预算回显用量、保存发 PUT、非法上限拦截', async () => {
    budgetStore = {
      hasBudget: true,
      limitMicro: '5000000',
      usedMicro: '1000000',
      pct: 20,
      level: 'ok',
      action: 'pause',
      blockNew: false,
      alert80Sent: false,
      alert100Sent: false,
    };
    localStorage.setItem('novel:lastWorkId', 'w1');
    container = document.getElementById('root') as HTMLElement;
    root = createRoot(container);
    window.location.hash = '#/settings/params';
    await act(async () => {
      root?.render(<App />);
    });
    await waitFor(() => document.querySelector('[data-testid="budget-field"]') !== null);
    const limitInput = document.querySelector<HTMLInputElement>('#budget-limit') as HTMLInputElement;
    expect(limitInput.value).toBe('5');
    expect(document.querySelector('[data-testid="budget-field"]')?.textContent).toContain('已用 ¥ 1.0000 / 上限 ¥ 5.00');

    await fill(limitInput, '0');
    await click(buttonByText('保存预算'));
    await waitFor(() => (document.querySelector('[data-testid="budget-field"]')?.textContent ?? '').includes('必须是大于 0') === true);
    expect(budgetPuts.length).toBe(0);

    await fill(limitInput, '20');
    await click(buttonByText('保存预算'));
    await waitFor(() => budgetPuts.length > 0);
    expect(budgetPuts[0]).toMatchObject({ limitYuan: 20, action: 'pause' });
  });

  it('双模型分别测试；Key 只显示后 4 位且保存不含明文', async () => {
    await renderSettings();
    await fill(document.querySelector<HTMLInputElement>('#chat-base') as HTMLInputElement, 'https://api.example.com/v1');
    await fill(document.querySelector<HTMLInputElement>('#chat-model') as HTMLInputElement, 'chat-model');
    await fill(document.querySelector<HTMLInputElement>('#chat-key') as HTMLInputElement, 'sk-test-secret-1234');
    const chatSection = document.querySelector<HTMLElement>('section[aria-label="对话模型"]') as HTMLElement;
    const testButton = [...chatSection.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === '测试连通性') as HTMLButtonElement;
    await click(testButton);
    await waitFor(() => chatSection.textContent?.includes('连通正常') === true);
    expect(chatSection.textContent).toContain('••••••••1234');
    expect(chatSection.textContent).not.toContain('sk-test-secret-1234');
    expect(modelTests[0]?.kind).toBe('chat');

    await click(buttonByText('保存模型设置'));
    await waitFor(() => modelPosts.some((post) => post.kind === 'chat'));
    const chatPost = modelPosts.find((post) => post.kind === 'chat') as {
      capabilities: { stream?: boolean; context_window?: number; context_len?: number };
    };
    // 主笔按能力位取模型：保存对话模型若不带 stream，设置页就永远配不出可用主笔。
    // 窗口键必须是 context_window（运行时 resolveContextWindow 只读它）；
    // 历史写法 context_len 会让 24K 本机模型被按 128K 组装上下文。
    expect(chatPost.capabilities).toMatchObject({ stream: true, context_window: 128000 });
    expect(chatPost.capabilities.context_len).toBeUndefined();

    await waitFor(() => settingsPuts.some((put) => put.models !== undefined));
    const saved = settingsPuts.find((put) => put.models !== undefined) as { models: { chat: Record<string, unknown> } };
    expect(saved.models.chat.keyLast4).toBe('1234');
    expect(JSON.stringify(saved)).not.toContain('sk-test-secret-1234');
  });

  it('重排候选数写入 capabilities；越界值被拦截', async () => {
    await renderSettings();
    await fill(document.querySelector<HTMLInputElement>('#rerank-base') as HTMLInputElement, 'http://127.0.0.1:8090');
    await fill(document.querySelector<HTMLInputElement>('#rerank-model') as HTMLInputElement, 'bge-reranker-v2-m3');
    await fill(document.querySelector<HTMLInputElement>('#rerank-candidates') as HTMLInputElement, '30');
    await click(buttonByText('保存模型设置'));
    await waitFor(() => modelPosts.some((post) => post.kind === 'rerank'));
    const rerankPost = modelPosts.find((post) => post.kind === 'rerank') as {
      capabilities: { candidateLimit: number; timeout_ms: number };
    };
    expect(rerankPost.capabilities).toMatchObject({ candidateLimit: 30, timeout_ms: 45000 });

    const savedCount = modelPosts.filter((post) => post.kind === 'rerank').length;
    await fill(document.querySelector<HTMLInputElement>('#rerank-candidates') as HTMLInputElement, '5');
    await click(buttonByText('保存模型设置'));
    await waitFor(() => (document.body.textContent ?? '').includes('重排候选数必须是 12–100 的整数') === true);
    expect(modelPosts.filter((post) => post.kind === 'rerank')).toHaveLength(savedCount);
  });

  it('对话超时写入 capabilities.timeout_ms：越界拦截、留空清除（主笔网关与巡检共用这一处）', async () => {
    await renderSettings();
    await fill(document.querySelector<HTMLInputElement>('#chat-base') as HTMLInputElement, 'https://api.example.com/v1');
    await fill(document.querySelector<HTMLInputElement>('#chat-model') as HTMLInputElement, 'chat-model');
    await fill(document.querySelector<HTMLInputElement>('#chat-timeout') as HTMLInputElement, '300');
    await click(buttonByText('保存模型设置'));
    await waitFor(() => modelPosts.some((post) => post.kind === 'chat'));
    const chatPosts = (): { capabilities: Record<string, unknown> }[] =>
      modelPosts.filter((post) => post.kind === 'chat') as { capabilities: Record<string, unknown> }[];
    expect(chatPosts()[0]?.capabilities.timeout_ms).toBe(300_000);

    // 5 秒低于下限 → 拦住，且一条都不发（不能半保存）
    const savedCount = chatPosts().length;
    await fill(document.querySelector<HTMLInputElement>('#chat-timeout') as HTMLInputElement, '5');
    await click(buttonByText('保存模型设置'));
    await waitFor(() => (document.body.textContent ?? '').includes('对话超时必须是 10–3600 秒的整数') === true);
    expect(chatPosts()).toHaveLength(savedCount);

    // 留空 = 清除，落回网关默认 60 秒：留着旧值就是「界面说没配、实际还在等 300 秒」
    await fill(document.querySelector<HTMLInputElement>('#chat-timeout') as HTMLInputElement, '');
    await click(buttonByText('保存模型设置'));
    await waitFor(() => chatPosts().length > savedCount);
    expect('timeout_ms' in (chatPosts().at(-1)?.capabilities ?? {})).toBe(false);
  });

  it('嵌入用本机预设：不填 Key 也能测通并保存（本机向量服务没有鉴权）', async () => {
    await renderSettings();
    const section = document.querySelector<HTMLElement>('section[aria-label="嵌入模型"]') as HTMLElement;
    const byLabel = (text: string): HTMLButtonElement =>
      [...section.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === text) as HTMLButtonElement;

    await click(byLabel('填入本机预设'));
    expect(document.querySelector<HTMLInputElement>('#embedding-base')?.value).toBe('http://127.0.0.1:11434/v1');
    expect(document.querySelector<HTMLInputElement>('#embedding-model')?.value).toBe('qwen3-embedding:4b');

    // 早先这里被前端「必须填 Key」拦住，逼人给本机模型塞一个假 Key
    await click(byLabel('测试连通性'));
    await waitFor(() => section.textContent?.includes('连通正常') === true);
    const probe = modelTests.find((item) => item.kind === 'embedding') as { key?: string };
    expect(probe.key).toBe('');

    await click(buttonByText('保存模型设置'));
    await waitFor(() => modelPosts.some((post) => post.kind === 'embedding'));
    const post = modelPosts.find((post) => post.kind === 'embedding') as {
      provider: string;
      key?: string;
      capabilities?: { timeout_ms?: number };
    };
    expect(post.provider).toBe('ollama');
    expect(post.key).toBeUndefined();
    // 本机地址 → 300s 超时随预设一起落库，免得又在生成期被 60s 掐断
    expect(post.capabilities?.timeout_ms).toBe(300_000);
  });

  it('新建对话模型有可见反馈：清空表单 + 状态文案 + 聚焦 Base URL（此前点了什么都没变）', async () => {
    await renderSettings();
    const section = document.querySelector<HTMLElement>('section[aria-label="对话模型"]') as HTMLElement;
    const base = document.querySelector<HTMLInputElement>('#chat-base') as HTMLInputElement;
    await fill(base, 'https://old.example.com/v1');

    await click(buttonByText('新建对话模型'));

    await waitFor(() => (section.textContent ?? '').includes('新建：填完点「保存模型设置」') === true);
    expect(base.value).toBe('');
    expect(document.activeElement?.id).toBe('chat-base');
  });

  it('11 本被拦、6 本质量提示；参数保存走工作设置', async () => {
    await renderSettings();
    await click(buttonByText('创作参数'));
    await fill(document.querySelector<HTMLInputElement>('#ref-count') as HTMLInputElement, '11');
    await click(buttonByText('保存参数'));
    await waitFor(() => document.body.textContent?.includes('最多 10 本') === true);
    expect(workPatches).toHaveLength(0);

    await fill(document.querySelector<HTMLInputElement>('#ref-count') as HTMLInputElement, '6');
    expect(document.body.textContent).toContain('6–10 本参考书可能稀释');
    await click(buttonByText('保存参数'));
    await waitFor(() => workPatches.length > 0);
    expect(workPatches[0]?.ref_count).toBe(6);
  });

  it('风格预设：未保存给琥珀提示，保存后回显「已保存生效」（此前选完看不出是否落库）', async () => {
    await renderSettings();
    await click(buttonByText('创作参数'));
    await waitFor(() => document.querySelector('#style-preset') !== null);
    const state = (): string => document.querySelector('[data-testid="style-preset-state"]')?.textContent ?? '';

    // 初始（服务器值为空）→ 明确「未使用」而不是空白
    await waitFor(() => state().includes('未使用预设') === true);

    // 只选择不保存 → 琥珀色「尚未保存」提示，指名保存按钮位置
    const select = document.querySelector<HTMLSelectElement>('#style-preset') as HTMLSelectElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(select, 'fanqie');
    await act(async () => {
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    expect(state()).toContain('尚未保存');
    expect(state()).toContain('番茄短句流');
    expect(state()).toContain('保存参数');
    expect(workPatches).toHaveLength(0);

    // 保存 → 请求带上预设 id，状态行回写为「已保存生效」
    await click(buttonByText('保存参数'));
    await waitFor(() => state().includes('当前已保存生效') === true);
    expect(state()).toContain('番茄短句流');
    expect(workPatches.at(-1)?.stylePreset).toBe('fanqie');
  });

  it('提示词保存即出新版本并生效（版本库）', async () => {
    promptVersionPosts = 0;
    await renderSettings();
    await click(buttonByText('提示词'));
    await waitFor(() => document.querySelector('#prompt-content') !== null);
    await fill(document.querySelector<HTMLTextAreaElement>('#prompt-content') as HTMLTextAreaElement, '你是小说主笔，只写当前章节。');
    await click(buttonByText('保存为新版本'));
    await waitFor(() => document.body.textContent?.includes('提示词已保存') === true);
    expect(promptVersionPosts).toBe(1);
    expect(document.body.textContent).toContain('当前 v2');
  });

  it('P0-3：L4 按 key 默认选中主笔模板，A/B 只列该 key 版本，保存落到该 id', async () => {
    await renderSettings();
    await click(buttonByText('提示词'));
    await waitFor(() => document.querySelector('#prompt-key') !== null);
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    const layerSelect = document.querySelector<HTMLSelectElement>('#prompt-layer') as HTMLSelectElement;
    setter?.call(layerSelect, 'L4');
    await act(async () => {
      layerSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();

    // 同层有 chapter_beat 与 chapter_draft 两条；默认必须是主笔模板，而不是排序第一的拍点模板。
    await waitFor(
      () => document.querySelector<HTMLSelectElement>('#prompt-key')?.value === 'L4.chapter_draft',
    );
    expect(document.querySelector('[data-testid="prompt-selected-key"]')?.textContent).toContain(
      'L4.chapter_draft',
    );
    expect(document.querySelector<HTMLTextAreaElement>('#prompt-content')?.value).toBe(
      '任务：写当前章节。',
    );

    // A/B 下拉只列主笔模板的两个版本，拍点模板的版本不得混入。
    const abOptions = [...document.querySelectorAll<HTMLOptionElement>('#ab-version-a option')].map(
      (option) => option.value,
    );
    expect(abOptions).toEqual(['pv-draft-2', 'pv-draft-1']);

    // 保存必须发往主笔模板的 id（呼应「映射漏键 = 200 假成功」的历史教训）。
    await fill(document.querySelector<HTMLTextAreaElement>('#prompt-content') as HTMLTextAreaElement, '按主笔模板写一章。');
    await click(buttonByText('保存为新版本'));
    await waitFor(() => promptVersionTargets.length === 1);
    expect(promptVersionTargets).toEqual(['t-L4-draft']);

    // 切到 L3 停用模板：标注不参与生成、禁止编辑与保存。
    setter?.call(layerSelect, 'L3');
    await act(async () => {
      layerSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    await waitFor(() => document.querySelector('[data-testid="prompt-not-participating"]') !== null);
    expect(document.querySelector<HTMLTextAreaElement>('#prompt-content')?.readOnly).toBe(true);
    expect(buttonByText('保存为新版本').disabled).toBe(true);
  });

  it('数据页清单与 manifest 段白名单一致；出域确认可保存', async () => {
    await renderSettings();
    await click(buttonByText('数据'));
    const kinds = [...document.querySelectorAll<HTMLElement>('[data-segment-kind]')].map(
      (item) => item.getAttribute('data-segment-kind'),
    );
    expect(kinds).toEqual([...CONTEXT_SEGMENT_KINDS]);
    await click(document.querySelector<HTMLInputElement>('#exfiltration-ack') as HTMLInputElement);
    await waitFor(() => settingsPuts.some((put) => put.exfiltrationAck === true));
  });

  it('数据页能列备份、手动备份并刷新；恢复要先输入确认词', async () => {
    await renderSettings();
    await click(buttonByText('数据'));
    // 进 Tab 自动拉一次账本
    await waitFor(() => document.querySelectorAll('[data-testid="backup-item"]').length === 1);
    expect(document.body.textContent).toContain('每日自动');

    await click(buttonByText('立即备份'));
    await waitFor(() => backupPosts.length === 1);
    expect(backupPosts[0]).toMatchObject({ kind: 'manual', label: '手动备份' });
    await waitFor(() => document.querySelectorAll('[data-testid="backup-item"]').length === 2);

    // 恢复必须显式确认：按钮先禁用，输入「恢复」后才可点
    await click(buttonByText('恢复到此份'));
    const confirmInput = document.querySelector<HTMLInputElement>('input[aria-label="恢复确认词"]') as HTMLInputElement;
    const confirmButton = buttonByText('确认恢复');
    expect(confirmButton.disabled).toBe(true);
    await fill(confirmInput, '恢复');
    await waitFor(() => (buttonByText('确认恢复').disabled as boolean) === false);
    await click(buttonByText('确认恢复'));
    await waitFor(() => restorePosts.length === 1);
    expect(restorePosts[0]?.backupId).toBe('bk-1');
  });
});
