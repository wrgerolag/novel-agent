// @vitest-environment jsdom
/**
 * S1-UI-04：2000 章虚拟滚动、自动保存、流式生成、检查点、成本常驻、⌘K 导出。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

let root: Root | null = null;
let container: HTMLElement;
let editorBody = '初始正文。';
let versionCounter = 1;
let savedBodies: string[] = [];
let adopted = 0;
let currentChapterNo = 1;
let exported = false;
let streamRequests = 0;
let mergedBodies: string[] = [];

const now = new Date().toISOString();

function chapter(no: number): Record<string, unknown> {
  return {
    id: `c${String(no)}`,
    workId: 'w1',
    chapterNo: no,
    volumeNo: Math.ceil(no / 100),
    title: `第 ${String(no)} 章`,
    orderIndex: no,
    status: 'adopted',
    currentVersionId: `v${String(no)}`,
    adoptedVersionId: `v${String(no)}`,
    wordCount: 500,
    rowVersion: 0,
    updatedAt: now,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(frames: readonly { event: string; data: unknown }[]): Response {
  const encoder = new TextEncoder();
  const text = frames.map((frame, index) => `id: ${String(index + 1)}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works/w1') return json({ id: 'w1', title: '2000 章作品', genre: '悬疑', status: 'writing', targetLength: 1000000, wordCountCached: 1000000, chapterCountCached: 2000, rowVersion: 0, createdAt: now, updatedAt: now });
  if (method === 'GET' && path === '/works/w1/chapters') {
    const cursor = Number(url.searchParams.get('cursor') ?? '0');
    const start = Number.isFinite(cursor) ? cursor : 0;
    const items = Array.from({ length: Math.min(200, 2000 - start) }, (_, index) => chapter(start + index + 1));
    const last = start + items.length;
    return json({ items, nextCursor: last < 2000 ? String(last) : null });
  }
  if (method === 'GET' && /^\/chapters\/c\d+$/u.test(path)) {
    const no = Number(path.split('/').pop()?.replace(/^c/u, '') ?? '0');
    const generated = no === 1 && streamRequests > 0;
    return json({
      chapter: chapter(no),
      currentVersion: {
        id: generated ? 'vg1' : `v${String(no)}`,
        versionNo: generated ? 2 : 1,
        body: generated ? '生成文本' : (no === currentChapterNo ? editorBody : `第${String(no)}章正文。`),
        wordCount: generated ? 2 : 500,
        origin: generated ? 'ai' : 'import',
        createdAt: now,
      },
      meta: null,
    });
  }
  if (method === 'POST' && path === '/chapters/c1/versions') {
    savedBodies.push(String(body?.body ?? ''));
    versionCounter += 1;
    return json({
      version: { id: `v${String(versionCounter)}`, versionNo: versionCounter, body: String(body?.body ?? ''), wordCount: 5, origin: 'human', createdAt: now },
      chapter: chapter(1),
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/generations') {
    return json({ generationId: 'g1', taskId: 't1', deduped: false }, 202);
  }
  if (method === 'GET' && path === '/generations/g1/stream') {
    streamRequests += 1;
    return sseResponse([
      { event: 'meta', data: { generationId: 'g1', chapterId: 'c1' } },
      { event: 'phase', data: { role: 'writer', status: 'started' } },
      { event: 'token', data: { i: 0, text: '生成' } },
      { event: 'token', data: { i: 1, text: '文本' } },
      { event: 'consistency', data: { open: 1, issues: [{ id: 'i1', dimension: 'char', severity: 'warn', quote: '她站在黑暗里', evidence: {} }] } },
      { event: 'style', data: { metrics: { sentenceCv: 0.5 }, hits: 0 } },
      { event: 'cost', data: { tokensIn: 120, tokensOut: 80, costMicro: '2860000', cumulativeMicro: '2860000', budgetPct: 3.5 } },
      { event: 'done', data: { status: 'completed', versionId: 'vg1', versionNo: 2, words: 2, durationMs: 100 } },
    ]);
  }
  if (method === 'GET' && path === '/chapters/c1/revisions') {
    return json({
      items: [
        {
          id: 'r1',
          versionNo: 2,
          body: '修订后的第一段。\n\n第二段保持。',
          wordCount: 16,
          wordCountUnit: 'cjk-v1',
          origin: 'ai',
          generationId: 'g1',
          createdAt: now,
          baseVersionId: 'v1',
        },
      ],
    });
  }
  if (method === 'GET' && path === '/chapters/c1/review-snapshots') return json({ items: [] });
  if (method === 'GET' && path === '/works/w1/recovery-candidates') return json({ items: [] });
  if (method === 'GET' && path === '/tasks') return json({ items: [], nextCursor: null });
  if (method === 'POST' && path === '/chapters/c1/review-snapshots') {
    return json({
      id: 'snap-1',
      chapterId: 'c1',
      sourceVersionId: 'v1',
      sourceReviewIds: ['i1'],
      items: Array.isArray(body?.items) ? body.items : [],
      guidance: body?.guidance ?? null,
      createdAt: now,
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/revisions/r1/merge') {
    mergedBodies.push(String(body?.body ?? ''));
    return json({
      version: { id: 'v9', versionNo: 9, body: String(body?.body ?? ''), wordCount: 5, origin: 'mixed', createdAt: now },
      chapter: chapter(1),
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/adopt') {
    adopted += 1;
    return json({ ...chapter(1), status: 'adopted' });
  }
  if (method === 'GET' && path === '/tasks/t1') {
    return json({ task: { id: 't1', type: 'chapter_write', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null }, steps: [] });
  }
  if (method === 'POST' && path === '/works/w1/export') {
    exported = true;
    return json({ exportId: 'e1', status: 'queued', progress: 0 }, 202);
  }
  if (method === 'GET' && path === '/exports/e1') {
    return json({ id: 'e1', workId: 'w1', format: 'epub', status: exported ? 'completed' : 'queued', progress: exported ? 100 : 0, fileName: 'test.epub', sizeBytes: 10, wordCount: 1000000, errorCode: null });
  }
  return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未覆盖：${method} ${path}` }), { status: 404, headers: { 'content-type': 'application/json' } });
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

function buttonByText(text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.textContent ?? '').trim() === text);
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

async function press(target: EventTarget, key: string, options: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderWorkspace(): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {
    window.location.hash = '#/works/w1/workspace';
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => document.body.textContent?.includes('2000') === true, 8000);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  editorBody = '初始正文。';
  versionCounter = 1;
  savedBodies = [];
  adopted = 0;
  currentChapterNo = 1;
  exported = false;
  streamRequests = 0;
  mergedBodies = [];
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

describe('S1-UI-04 工作台', () => {
  it('2000 章虚拟滚动（DOM 只渲染窗口）+ 自动保存 ≤30s', async () => {
    // 页面首次加载 10 页章节 + 恢复焦点，留足时间

    await renderWorkspace();
    expect(document.querySelectorAll('.ui-virtual__item').length).toBeLessThan(100);
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    expect(editor.value).toBe('初始正文。');
    await fill(editor, '人工修改后的正文。');
    await waitFor(() => savedBodies.length > 0, 3000);
    expect(savedBodies[0]).toBe('人工修改后的正文。');
    expect(document.body.textContent).toContain('已保存');
  }, 15000);

  it('流式生成：token 上屏、校验清单可勾选/不修改、成本常驻、检查点三动作', async () => {
    await renderWorkspace();
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.body.textContent?.includes('生成文本') === true, 5000);
    expect(document.body.textContent).toContain('本章 ¥ 2.8600');
    await click(buttonByText('校验'));
    expect(document.body.textContent).toContain('她站在黑暗里');
    const waive = buttonByText('不修改');
    expect(waive.disabled).toBe(false);
    await click(waive);
    expect(buttonByText('已选不修改')).toBeDefined();
    expect(buttonByText('确认清单（生成快照）').disabled).toBe(false);
    await click(buttonByText('检查点'));
    expect(buttonByText('采纳并继续')).toBeDefined();
    expect(buttonByText('重生成')).toBeDefined();
    expect(buttonByText('暂停')).toBeDefined();
  }, 15000);

  it('修订稿逐段确认：默认用修稿，可改「用原稿」后合并提交', async () => {
    await renderWorkspace();
    await click(buttonByText('检查点'));
    await waitFor(() => document.body.textContent?.includes('待合并修订稿') === true);
    await click(buttonByText('逐段确认'));
    await waitFor(() => document.querySelector('#merge-hunk') !== null || document.querySelectorAll('[data-testid="merge-hunk"]').length > 0);
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="改动 1 的选择"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    select.value = 'original';
    await act(async () => {
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    await click(buttonByText('完成合并'));
    await waitFor(() => mergedBodies.length > 0);
    expect(mergedBodies[0]).toBe('初始正文。');
  }, 15000);

  it('⌘K：采纳当前章 + 打开导出（范围/格式/下载链接）', async () => {
    await renderWorkspace();
    await press(window, 'k', { ctrlKey: true });
    let input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '采纳当前章');
    await press(input, 'Enter');
    await waitFor(() => adopted > 0);
    await waitFor(() => document.body.textContent?.includes('第 2 章') === true);

    await press(window, 'k', { ctrlKey: true });
    input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '导出作品');
    await press(input, 'Enter');
    await waitFor(() => document.querySelector('#export-scope') !== null);
    await click(buttonByText('开始导出'));
    await waitFor(() => document.body.textContent?.includes('completed') === true);
    const link = [...document.querySelectorAll<HTMLAnchorElement>('a')].find((item) => item.textContent?.includes('下载'));
    expect(link?.getAttribute('href')).toContain('/exports/e1/download');
    expect(exported).toBe(true);
  }, 15000);
});
