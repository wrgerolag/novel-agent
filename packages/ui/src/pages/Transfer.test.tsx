// @vitest-environment jsdom
/**
 * 导入导出页（原来是个原型壳）。
 *
 * 改造前的现场：整页零 api 引用，StatStrip 写死「上次导出 EPUB · 20 章 · 2 分钟前」，
 * 「最近任务」列着《记忆档案馆》《北川来信》两部不存在的书，导出/导入按钮只弹 toast。
 * 这个用例同时钉三件事：假数据必须消失、导出必须真的建任务并跟到可下载、
 * 非法区间必须在客户端拦住而不是发出去吃 400。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { buildExportScope } from './SettingsTransferPages';

const now = new Date().toISOString();

let root: Root | null = null;
let exportStatus = 'running';
let exportProgress = 0.4;
const exportBodies: Record<string, unknown>[] = [];

function json(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function exportView(): Record<string, unknown> {
  return {
    id: 'e1',
    workId: 'w1',
    format: 'epub',
    status: exportStatus,
    progress: exportProgress,
    fileName: '雾港来信.epub',
    sizeBytes: 256 * 1024,
    wordCount: 95459,
    errorCode: null,
  };
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works') {
    return json({ items: [workItem()], nextCursor: null });
  }
  if (method === 'GET' && path === '/works/w1') {
    return json(workItem());
  }
  if (method === 'POST' && path === '/works/w1/export') {
    if (body !== null) exportBodies.push(body);
    return json({ exportId: 'e1', status: 'queued', progress: 0 });
  }
  if (method === 'GET' && path === '/exports/e1') {
    return json(exportView());
  }
  return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未 mock 的路由：${method} ${path}` }), {
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
});

function workItem(): Record<string, unknown> {
  return {
    id: 'w1',
    title: '雾港来信',
    genre: '悬疑',
    status: 'writing',
    targetLength: 200000,
    wordCount: 95459,
    chapterCount: 30,
    rowVersion: 3,
    createdAt: now,
    updatedAt: now,
  };
}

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

function byTestId(testid: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  if (element === null) throw new Error(`找不到元素：${testid}`);
  return element;
}

/** StatStrip 的读数按 label 取，避免整页文本匹配把别处的数字也算进来。 */
function statValue(label: string): string {
  const entry = [...document.querySelectorAll('.ui-stat')].find(
    (item) => item.querySelector('.ui-stat__label')?.textContent === label,
  );
  return entry?.querySelector('.ui-stat__value')?.textContent ?? '';
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

async function select(id: string, value: string): Promise<void> {
  const element = document.querySelector<HTMLSelectElement>(`#${id}`);
  if (element === null) throw new Error(`找不到下拉：${id}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
}

async function input(id: string, value: string): Promise<void> {
  const element = document.querySelector<HTMLInputElement>(`#${id}`);
  if (element === null) throw new Error(`找不到输入框：${id}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

async function renderApp(): Promise<void> {
  await act(async () => {
    root = createRoot(document.querySelector('#root') as HTMLElement);
    root.render(<App />);
  });
  await waitFor(() => document.querySelector('[data-testid="page-transfer"]') !== null);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  localStorage.setItem('novel:lastWorkId', 'w1');
  exportStatus = 'running';
  exportProgress = 0.4;
  exportBodies.length = 0;
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  window.location.hash = '#/transfer';
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
});

describe('① buildExportScope（纯函数）', () => {
  it('全部直接通过；卷号与区间各自拦住非法输入', () => {
    expect(buildExportScope('all', '', '', '')).toEqual({ scope: 'all' });
    expect(buildExportScope('volume', '2', '', '')).toEqual({ scope: 'volume', volumeNo: 2 });
    expect(buildExportScope('volume', '0', '', '')).toBeNull();
    expect(buildExportScope('volume', 'abc', '', '')).toBeNull();
    expect(buildExportScope('range', '', '3', '9')).toEqual({ scope: 'range', fromChapter: 3, toChapter: 9 });
    expect(buildExportScope('range', '', '9', '3')).toBeNull();
    expect(buildExportScope('range', '', '0', '3')).toBeNull();
  });
});

describe('② 原型壳的假数据必须消失', () => {
  it('页面不再出现写死的两部书名与假统计，读的是服务端派生值', async () => {
    await renderApp();
    await waitFor(() => statValue('章数') === '30');

    expect(document.body.textContent).not.toContain('记忆档案馆');
    expect(document.body.textContent).not.toContain('北川来信');
    expect(document.body.textContent).not.toContain('2 分钟前');
    // 字数走 1.1 的现算口径：95459 字在界面上是 9.5 万，而不是缓存列的 0
    expect(statValue('字数')).toContain('9.5 万');
    expect(statValue('当前作品')).toBe('雾港来信');
  });
});

describe('③ 导出真的建任务并跟到可下载', () => {
  it('章区间 → 请求体带 scope；完成后出现下载链接与文件名', async () => {
    await renderApp();
    await click(byTestId('transfer-export-open'));

    await select('export-range', 'range');
    await waitFor(() => document.querySelector('#export-from') !== null);
    await input('export-from', '5');
    await input('export-to', '12');
    await click(byTestId('transfer-export-start'));

    await waitFor(() => exportBodies.length === 1);
    expect(exportBodies[0]).toEqual({ format: 'epub', scope: { scope: 'range', fromChapter: 5, toChapter: 12 } });
    expect(byTestId('transfer-export-task').textContent).toContain('生成中');

    exportStatus = 'completed';
    exportProgress = 1;
    await waitFor(() => byTestId('transfer-export-status').textContent?.includes('已完成') === true);
    const link = byTestId('transfer-export-download');
    expect(link.getAttribute('href')).toContain('/exports/e1/download');
    expect(byTestId('transfer-export-task').textContent).toContain('雾港来信.epub');
  });

  it('结束章小于起始章时拦住：不发请求，直接把原因写在对话框里', async () => {
    await renderApp();
    await click(byTestId('transfer-export-open'));
    await select('export-range', 'range');
    await waitFor(() => document.querySelector('#export-from') !== null);
    await input('export-from', '12');
    await input('export-to', '3');
    await click(byTestId('transfer-export-start'));

    await flush();
    expect(exportBodies).toHaveLength(0);
    expect(byTestId('transfer-export-error').textContent).toContain('章区间不合法');
  });

  it('任务失败时显示失败原因，而不是假装完成', async () => {
    exportStatus = 'failed';
    exportProgress = 0;
    const failingFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), 'http://localhost');
      const path = url.pathname.replace(/^\/api\/v1/u, '');
      const method = init?.method ?? 'GET';
      if (method === 'GET' && (path === '/works' || path === '/works/w1')) return json(workItem());
      if (method === 'POST' && path === '/works/w1/export') return json({ exportId: 'e1', status: 'queued', progress: 0 });
      if (method === 'GET' && path === '/exports/e1') {
        return json({ ...exportView(), status: 'failed', progress: 0, fileName: null, errorCode: 'E_EXPORT_NO_CHAPTERS' });
      }
      return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未 mock：${method} ${path}` }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', failingFetch);

    await renderApp();
    await click(byTestId('transfer-export-open'));
    await click(byTestId('transfer-export-start'));
    await waitFor(() => document.querySelector('[data-testid="transfer-export-failed"]') !== null);
    expect(byTestId('transfer-export-failed').textContent).toContain('E_EXPORT_NO_CHAPTERS');
    expect(document.querySelector('[data-testid="transfer-export-download"]')).toBeNull();
  });
});

describe('④ 导入这条路指向真页面', () => {
  it('点「去导入页」跳 #/import，不再留第二套空表单', async () => {
    await renderApp();
    await click(byTestId('transfer-import-goto'));
    await waitFor(() => window.location.hash === '#/import');
  });
});
