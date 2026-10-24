// @vitest-environment jsdom
/**
 * 通读模式（批次 7.2）：连续滚动分页、跳章、书签、批注回流成待办。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../App';

const now = new Date().toISOString();
let root: Root | null = null;
let container: HTMLElement;
let notes: Record<string, unknown>[] = [];
let created: Record<string, unknown>[] = [];
let deleted: string[] = [];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function chapterItem(no: number): Record<string, unknown> {
  return {
    id: `c${String(no)}`,
    workId: 'w1',
    chapterNo: no,
    volumeNo: 1,
    title: `标题${String(no)}`,
    orderIndex: no,
    status: 'adopted',
    currentVersionId: `v${String(no)}`,
    adoptedVersionId: `v${String(no)}`,
    wordCount: 500,
    rowVersion: 0,
    updatedAt: now,
  };
}

function manuscript(no: number): Record<string, unknown> {
  return {
    chapterNo: no,
    volumeNo: 1,
    title: `标题${String(no)}`,
    status: 'adopted',
    wordCount: 12,
    body: `第${String(no)}章正文。\n\n第二段。`,
  };
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works/w1') {
    return json({ id: 'w1', title: '通读作品', genre: '悬疑', status: 'writing', rowVersion: 0, createdAt: now, updatedAt: now });
  }
  if (method === 'GET' && path === '/works/w1/chapters') {
    return json({ items: [1, 2, 3].map(chapterItem), nextCursor: null });
  }
  if (method === 'GET' && path === '/works/w1/manuscript') {
    const from = Number(url.searchParams.get('fromChapterNo') ?? '1');
    if (from <= 1) return json({ items: [manuscript(1), manuscript(2)], nextFromChapterNo: 3 });
    return json({ items: [manuscript(3)], nextFromChapterNo: null });
  }
  if (method === 'GET' && path === '/works/w1/materials') {
    return json({ items: notes, nextCursor: null });
  }
  if (method === 'POST' && path === '/works/w1/materials') {
    created.push(body ?? {});
    const createdNote = {
      id: `note-${String(created.length)}`,
      workId: 'w1',
      kind: 'idea',
      title: body?.title ?? null,
      content: body?.content ?? '',
      tags: body?.tags ?? [],
      source: body?.source ?? null,
      createdAt: now,
      updatedAt: now,
    };
    notes = [createdNote, ...notes];
    return json(createdNote, 201);
  }
  if (method === 'DELETE' && path.startsWith('/materials/')) {
    const id = path.split('/').pop() as string;
    deleted.push(id);
    notes = notes.filter((note) => note.id !== id);
    return json({ deleted: true });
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

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

function buttonByText(text: string, scope: ParentNode = document): HTMLButtonElement {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.textContent ?? '').trim() === text);
  if (button === undefined) throw new Error(`找不到按钮：${text}`);
  return button;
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

async function renderReading(): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {
    window.location.hash = '#/works/w1/read';
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => (document.body.textContent ?? '').includes('第1章正文'));
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  localStorage.clear();
  notes = [];
  created = [];
  deleted = [];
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

describe('批次 7.2 通读模式', () => {
  it('首屏连续列出正文，加载更多追加下一批；到底后不再给按钮', async () => {
    await renderReading();
    expect(document.querySelectorAll('.reading-chapter')).toHaveLength(2);
    expect(document.body.textContent).toContain('第2章正文');

    await click(buttonByText('加载更多（从第 3 章起）'));
    await waitFor(() => document.querySelectorAll('.reading-chapter').length === 3);
    expect(document.body.textContent).toContain('第3章正文');
    expect(document.body.textContent).toContain('已经到底了');
  }, 20000);

  it('留书签写进本机，重开页面能给出「回到书签」', async () => {
    await renderReading();
    const second = document.querySelector<HTMLElement>('[data-chapter-no="2"]') as HTMLElement;
    await click(buttonByText('留书签', second));
    expect(localStorage.getItem('novel:bookmark:w1')).toBe('2');
    await waitFor(() => document.body.textContent?.includes('回到书签（第 2 章）') === true);
  }, 20000);

  it('批注存为带「通读批注」标签的素材，并出现在待办里；处理完可删除', async () => {
    await renderReading();
    const first = document.querySelector<HTMLElement>('[data-chapter-no="1"]') as HTMLElement;
    await click(buttonByText('写批注', first));
    await waitFor(() => document.querySelector('textarea[aria-label="批注内容"]') !== null);
    await fill(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注内容"]') as HTMLTextAreaElement, '这里节奏太慢，下一轮删一段。');
    await click(buttonByText('保存为待办'));

    await waitFor(() => created.length === 1);
    expect(created[0]).toMatchObject({ kind: 'idea', tags: ['通读批注'], source: { from: '第 1 章' } });
    expect(String(created[0]?.content)).toContain('节奏太慢');
    await waitFor(() => document.querySelectorAll('[data-testid="reading-note"]').length === 1);
    expect(document.body.textContent).toContain('通读批注（1）');

    await click(buttonByText('处理完，删除'));
    await waitFor(() => deleted.length === 1);
    await waitFor(() => document.querySelectorAll('[data-testid="reading-note"]').length === 0);
  }, 20000);

  it('7.2 补漏：选中某段写批注，来源记到「第 N 段」', async () => {
    await renderReading();
    const article = document.querySelector<HTMLElement>('[data-chapter-no="1"]') as HTMLElement;
    const second = [...article.querySelectorAll('p')][1] as HTMLElement;
    const range = document.createRange();
    range.selectNodeContents(second);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await act(async () => {
      document.querySelector('.reading-main')?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      await Promise.resolve();
    });

    await click(buttonByText('写批注', article));
    await waitFor(() => document.querySelector('textarea[aria-label="批注内容"]') !== null);
    expect(document.body.textContent).toContain('第二段。');
    await fill(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注内容"]') as HTMLTextAreaElement, '这段可以并到上一段。');
    await click(buttonByText('保存为待办'));

    await waitFor(() => created.length === 1);
    expect(created[0]?.source).toEqual({ from: '第 1 章', paragraph: 2 });
    await waitFor(() => (document.body.textContent ?? '').includes('第 2 段'));
  }, 20000);
});
