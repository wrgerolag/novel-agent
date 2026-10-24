// @vitest-environment jsdom
/**
 * S3-UI-02 灵感素材库页：标签检索、新建、从参考书摘录并标来源。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

const now = new Date().toISOString();

function material(index: number, tags: readonly string[]): Record<string, unknown> {
  return {
    id: `m${String(index)}`,
    workId: 'w1',
    kind: index % 2 === 0 ? 'excerpt' : 'idea',
    title: `素材 ${String(index)}`,
    content: `第 ${String(index)} 条素材内容：玉佩的刻痕被磨平了。`,
    tags,
    source: index % 2 === 0 ? { from: '参考书《旧档钩沉》第 3 章', refId: 'ref-1' } : null,
    createdAt: now,
    updatedAt: now,
  };
}

/** 固定 10 条：每个用例前重置，避免 DELETE 用例把共享数组改小、后面用例凭空少条（顺序依赖）。 */
function initialMaterials(): Record<string, unknown>[] {
  return [
    material(1, ['道具', '开场']),
    material(2, ['道具']),
    material(3, ['节奏']),
    material(4, ['节奏', '开场']),
    material(5, ['台词']),
    material(6, ['台词', '道具']),
    material(7, ['开场']),
    material(8, ['节奏']),
    material(9, ['道具']),
    material(10, ['台词']),
  ];
}

let ALL = initialMaterials();

let root: Root | null = null;
let container: HTMLElement;
let created: Record<string, unknown>[] = [];
let deleted: string[] = [];
let materialRequests: string[] = [];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works/w1') {
    return json({ id: 'w1', title: '素材作品', genre: '悬疑', status: 'writing', rowVersion: 0, createdAt: now, updatedAt: now });
  }
  if (method === 'GET' && path === '/works/w1/materials') {
    const tags = (url.searchParams.get('tags') ?? '').split(',').filter((tag) => tag !== '');
    materialRequests.push(tags.join(','));
    const items = tags.length === 0 ? ALL : ALL.filter((item) => tags.some((tag) => (item.tags as string[]).includes(tag)));
    return json({ items, nextCursor: null });
  }
  if (method === 'POST' && path === '/works/w1/materials') {
    created.push(body ?? {});
    return json(material(20, ((body?.tags as string[] | undefined) ?? [])), 201);
  }
  if (method === 'DELETE' && /^\/materials\/m\d+$/u.test(path)) {
    const id = path.split('/').pop() as string;
    deleted.push(id);
    ALL = ALL.filter((item) => item.id !== id);
    return json({ deleted: true });
  }
  if (method === 'GET' && path === '/search') {
    return json({
      items: [
        {
          kind: 'ref',
          id: 'chunk-9',
          title: '旧档钩沉',
          snippet: '玉佩内侧的编号被人用指甲反复磨过。',
          score: 0.7,
          source: { refId: 'ref-1', chapterId: 'rc9', chunkIdx: 2, chapterIdx: 6 },
        },
      ],
      degraded: false,
      routes: { refs: ['trgm'] },
    });
  }
  return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未覆盖：${method} ${path}` }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
});

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await flush(25);
  }
}

function buttonByLabel(label: string, root: ParentNode = document): HTMLButtonElement {
  const button = root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (button === null) throw new Error(`找不到控件：${label}`);
  return button;
}

function buttonByText(text: string, root: ParentNode = document): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.textContent ?? '').trim() === text);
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

async function renderMaterials(): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {
    window.location.hash = '#/materials';
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => document.querySelectorAll('[data-testid="material-item"]').length === 10);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  localStorage.clear();
  localStorage.setItem('novel:lastWorkId', 'w1');
  created = [];
  deleted = [];
  materialRequests = [];
  ALL = initialMaterials();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  delete (navigator as { clipboard?: unknown }).clipboard;
  vi.unstubAllGlobals();
});

describe('S3-UI-02 灵感素材库', () => {
  it('列出素材并汇总标签，按标签检索走服务端过滤', async () => {
    await renderMaterials();
    expect(document.body.textContent).toContain('灵感素材库');
    expect(document.body.textContent).toContain('注入生成时优先级低于作品档案');
    expect(materialRequests[0]).toBe('');

    await click(buttonByLabel('按标签 道具 筛选，共 4 条'));
    await waitFor(() => document.querySelectorAll('[data-testid="material-item"]').length === 4);
    expect(materialRequests[materialRequests.length - 1]).toBe('道具');
    expect(document.querySelector('[data-testid="active-tag-filter"]')?.textContent).toContain('按标签筛选：道具');


    await click(buttonByText('清空筛选'));
    await waitFor(() => document.querySelectorAll('[data-testid="material-item"]').length === 10);
  });

  it('新建素材带标签提交（多标签分隔、去重）', async () => {
    await renderMaterials();
    await fill(document.querySelector<HTMLInputElement>('#material-title') as HTMLInputElement, '灯的用法');
    await fill(document.querySelector<HTMLTextAreaElement>('#material-content') as HTMLTextAreaElement, '灯芯爆响作章节收束音。');
    await fill(document.querySelector<HTMLInputElement>('#material-tags') as HTMLInputElement, '节奏、开场，节奏');
    await click(buttonByText('保存素材'));
    await waitFor(() => created.length === 1);
    expect(created[0]).toMatchObject({
      kind: 'idea',
      title: '灯的用法',
      content: '灯芯爆响作章节收束音。',
      tags: ['节奏', '开场'],
    });
  });

  it('内容为空时明确拒绝，不发请求', async () => {
    await renderMaterials();
    await click(buttonByText('保存素材'));
    await waitFor(() => document.body.textContent?.includes('内容不能为空') === true);
    expect(created).toHaveLength(0);
  });

  it('从参考书摘录为素材：来源标注到章', async () => {
    await renderMaterials();
    await fill(document.querySelector<HTMLInputElement>('[aria-label="参考书检索词"]') as HTMLInputElement, '玉佩');
    await click(buttonByText('检索'));
    await waitFor(() => document.querySelector('[data-testid="excerpt-item"]') !== null);
    // chapterIdx 从 0 计，展示与落库都要 +1。
    expect(document.body.textContent).toContain('《旧档钩沉》 第 7 章');
    const hit = document.querySelector<HTMLElement>('[data-testid="excerpt-item"]') as HTMLElement;
    await click(buttonByText('摘录为素材', hit));
    await waitFor(() => created.length === 1);
    expect(created[0]).toMatchObject({
      kind: 'excerpt',
      title: '旧档钩沉',
      content: '玉佩内侧的编号被人用指甲反复磨过。',
      tags: ['摘录'],
      source: { from: '参考书《旧档钩沉》第 7 章', refId: 'ref-1' },
    });
  });

  it('删除素材走 #48 DELETE', async () => {
    await renderMaterials();
    const item = document.querySelector<HTMLElement>('[data-testid="material-item"]') as HTMLElement;
    await click(buttonByText('删除', item));
    await waitFor(() => deleted.length === 1);
    expect(deleted[0]).toBe('m1');
    await waitFor(() => document.querySelectorAll('[data-testid="material-item"]').length === 9);
  });

  it('复制素材到剪贴板；插入正文由工作台素材库承担（此处只复制）', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await renderMaterials();
    const item = document.querySelector<HTMLElement>('[data-testid="material-item"]') as HTMLElement;
    await click(buttonByText('复制', item));
    await waitFor(() => writeText.mock.calls.length === 1);
    expect(writeText.mock.calls[0]?.[0]).toContain('玉佩的刻痕被磨平了');
    await waitFor(() => document.body.textContent?.includes('已复制素材') === true);
    expect(document.body.textContent).toContain('要带来源请用工作台的「素材库」插入');
  });
});
