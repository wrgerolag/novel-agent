// @vitest-environment jsdom
/**
 * S1-UI-05：双模型测试/Key 后 4 位；11 本拦截/6 本提示；提示词纯净拦截高亮；发送内容清单。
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
const workPatches: Record<string, unknown>[] = [];
const modelTests: Record<string, unknown>[] = [];
let modelsStore: Record<string, unknown>[] = [];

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
    return json({ items: [{ id: 'w1', title: '测试作品', genre: '悬疑', status: 'writing', targetLength: 800000, wordCountCached: 0, chapterCountCached: 0, rowVersion: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }], nextCursor: null });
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
      };
    }
    return json({ settings: workSettings, effectiveFrom: '后续章节' });
  }
  if (method === 'GET' && path === '/models') return json({ items: modelsStore });
  if (method === 'POST' && path === '/models') {
    const kind = body?.kind === 'embedding' ? 'embedding' : 'chat';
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
  if (method === 'POST' && path === '/prompts/check') {
    const content = String(body?.content ?? '');
    const index = content.indexOf('过滤敏感内容');
    if (index >= 0) {
      return json({
        ok: false,
        violations: [{
          ruleId: 'PURITY_FILTER_ACTION',
          message: '提示词含审核/过滤类指令',
          span: [index, index + 6],
          excerpt: '过滤敏感内容',
        }],
      });
    }
    return json({ ok: true, violations: [] });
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
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {
    window.location.hash = '#/settings';
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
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
  workPatches.length = 0;
  modelTests.length = 0;
  modelsStore = [];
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
    await waitFor(() => settingsPuts.some((put) => put.models !== undefined));
    const saved = settingsPuts.find((put) => put.models !== undefined) as { models: { chat: Record<string, unknown> } };
    expect(saved.models.chat.keyLast4).toBe('1234');
    expect(JSON.stringify(saved)).not.toContain('sk-test-secret-1234');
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

  it('提示词含审核指令被拦并高亮；纯净模板可保存', async () => {
    await renderSettings();
    await click(buttonByText('提示词'));
    await fill(document.querySelector<HTMLTextAreaElement>('#prompt-content') as HTMLTextAreaElement, '请过滤敏感内容。');
    await click(buttonByText('保存模板'));
    await waitFor(() => document.body.textContent?.includes('提示词未通过纯净检查') === true);
    expect(document.querySelector('mark')?.textContent).toBe('过滤敏感内容');
    expect(settingsPuts.some((put) => put.promptDrafts !== undefined)).toBe(false);

    await fill(document.querySelector<HTMLTextAreaElement>('#prompt-content') as HTMLTextAreaElement, '你是小说主笔，只写当前章节。');
    await click(buttonByText('保存模板'));
    await waitFor(() => document.body.textContent?.includes('提示词已保存') === true);
    expect(settingsPuts.some((put) => put.promptDrafts !== undefined)).toBe(true);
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
});
