// @vitest-environment jsdom
/**
 * 参考书总览页（全库素材池）：总数/字数/向量汇总、搜索、挂载与解除挂载。
 * 覆盖两条硬口径——库里超过一页必须翻页取全量（否则「我有多少本」少报），
 * 以及「一部作品都还没有」时清单照样能列（挂载按钮才需要作品）。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { needsVectors, statusLabelOf, summarizePool } from './ReferenceLibraryPage';
import type { PoolRefItem } from '../api/client';

const now = new Date().toISOString();

let pool: PoolRefItem[] = [];
let workRefIds: string[] = [];
let poolRequests: { q: string; limit: number; offset: number }[] = [];
let attachCalls: string[] = [];
let detachCalls: string[] = [];
let root: Root | null = null;

function book(index: number, over?: Partial<PoolRefItem>): PoolRefItem {
  const title = `参考书 ${String(index)}`;
  const id = `p${String(index)}`;
  return {
    id,
    title,
    format: 'txt',
    sizeBytes: 1000,
    wordCount: 100_000,
    chapterCount: 100,
    excludedChapters: 0,
    status: 'ready',
    errorCode: null,
    createdAt: now,
    workCount: 1,
    vectorChunks: 200,
    workIds: ['w1'],
    fileName: `${title}-96d3211c.txt`,
    filePath: `D:\\code\\book\\data\\refs\\library\\${title}-96d3211c.txt`,
    ...over,
  };
}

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

  if (method === 'GET' && path === '/works') {
    return json({ items: [{ id: 'w1', title: '连载作品', genre: '悬疑', status: 'draft', rowVersion: 1 }], nextCursor: null });
  }
  // 全库素材池（GET /refs）
  if (method === 'GET' && path === '/refs') {
    const q = url.searchParams.get('q') ?? '';
    const limit = Number(url.searchParams.get('limit') ?? '30');
    const offset = Number(url.searchParams.get('offset') ?? '0');
    poolRequests.push({ q, limit, offset });
    const filtered = pool.filter((item) => q === '' || item.title.includes(q));
    return json({
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
      limit: 10,
    });
  }
  // 当前作品已挂的书（挂载按钮与「参与融合」计数用）
  if (method === 'GET' && path === '/works/w1/refs') {
    return json({
      items: pool
        .filter((item) => workRefIds.includes(item.id))
        .map((item) => ({ ...item, participate: item.status === 'ready', attached: true })),
      count: workRefIds.length,
      limit: 10,
      participating: workRefIds.length,
      refCount: 3,
    });
  }
  if (method === 'POST' && path === '/works/w1/refs/attach') {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { ref_id: string }) : null;
    const target = pool.find((item) => item.id === body?.ref_id);
    if (target === undefined) return json(null, 404);
    attachCalls.push(target.id);
    if (!workRefIds.includes(target.id)) workRefIds = [...workRefIds, target.id];
    return json({ refId: target.id, attached: true, alreadyAttached: false, participate: true }, 201);
  }
  if (method === 'POST' && /^\/works\/w1\/refs\/[^/]+\/detach$/u.test(path)) {
    const id = path.split('/')[4] ?? '';
    const target = pool.find((item) => item.id === id);
    if (target === undefined) return json(null, 404);
    detachCalls.push(id);
    workRefIds = workRefIds.filter((item) => item !== id);
    return json({ refId: id, detached: true, otherWorks: 0 });
  }
  return json({ items: [], nextCursor: null });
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

function statValue(label: string): string {
  const entry = [...document.querySelectorAll('.ui-stat')].find(
    (item) => item.querySelector('.ui-stat__label')?.textContent === label,
  );
  return entry?.querySelector('.ui-stat__value')?.textContent ?? '';
}

function buttonByTestId(testid: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(`[data-testid="${testid}"]`);
  if (button === null) throw new Error(`找不到按钮：${testid}`);
  return button;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

async function fill(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

function initialPool(): PoolRefItem[] {
  return [
    book(1),
    book(2, { title: '御兽契约录', wordCount: 1_223_846, chapterCount: 640, vectorChunks: 2452 }),
    book(3, { title: '坠落女王', status: 'parsing', wordCount: 0, chapterCount: 0, vectorChunks: 0, workIds: [], workCount: 0 }),
    book(4, { title: '坏档', status: 'failed', errorCode: 'E_REF_EMBED_FAILED', vectorChunks: 0, workIds: [], workCount: 0 }),
    book(5, { title: '共用书', workCount: 3, workIds: ['w1', 'w2', 'w3'] }),
  ];
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  localStorage.setItem('novel:lastWorkId', 'w1');
  pool = initialPool();
  workRefIds = ['p1', 'p5'];
  poolRequests = [];
  attachCalls = [];
  detachCalls = [];
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
});

async function renderPage(): Promise<void> {
  window.location.hash = '#/refs';
  root = createRoot(document.getElementById('root') as HTMLElement);
  await act(async () => {
    root?.render(<App />);
  });
  await flush(40);
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  localStorage.clear();
});

describe('参考书总览页', () => {
  it('列出全库书目并汇总本数、已解析字数/向量块与挂载情况', async () => {
    await renderPage();
    await waitFor(() => document.querySelector('[data-testid="ref-row-p2"]') !== null);
    expect(statValue('库中本数')).toBe('5');
    expect(statValue('多作品共用')).toBe('1');
    // 未解析成功的书不计入字数与向量块（失败档不该混进「已解析」）
    expect(statValue('已解析字数')).toBe((100_000 + 1_223_846 + 100_000).toLocaleString('zh-CN'));
    expect([...document.querySelectorAll('.ui-stat__hint')].map((item) => item.textContent ?? '').join(' | '))
      .toContain('2852 个向量块');
    expect(document.body.textContent).toContain('御兽契约录');
    expect(document.querySelector('[data-testid="ref-row-p3"]')?.textContent).toContain('解析中');
    expect(document.querySelector('[data-testid="ref-row-p4"]')?.textContent).toContain('解析失败');
    expect(document.querySelector('[data-testid="ref-row-p4"]')?.textContent).toContain('E_REF_EMBED_FAILED');
    expect(document.querySelector('[data-testid="ref-row-p5"]')?.textContent).toContain('当前作品已挂');
    // 已解析但没挂的书可挂；解析失败的书按钮禁点并说明原因
    expect(document.querySelector<HTMLButtonElement>('[data-testid="ref-attach-p2"]')?.disabled).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('[data-testid="ref-attach-p4"]')?.disabled).toBe(true);
    expect(document.querySelector('[data-testid="ref-attach-p4"]')?.getAttribute('title'))
      .toContain('还没解析完成');
  });

  it('每本都指出文件在哪，并能复制完整路径', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { written.push(text); } },
    });
    await renderPage();
    await waitFor(() => document.querySelector('[data-testid="ref-row-p2"]') !== null);
    const target = pool.find((item) => item.id === 'p2') as PoolRefItem;
    // 文件名就是书名的可读形态，界面直接把它摆出来
    expect(document.querySelector('[data-testid="ref-file-p2"]')?.textContent).toContain(target.fileName);
    expect(document.querySelector('[data-testid="ref-file-p2"]')?.getAttribute('title')).toBe(target.filePath);

    await click(buttonByTestId('ref-copy-path-p2'));
    await waitFor(() => written.includes(target.filePath));
    expect(buttonByTestId('ref-copy-path-p2').textContent).toBe('已复制');
  });

  it('库里超过一页时翻页取全量，本数不少报', async () => {
    pool = Array.from({ length: 130 }, (_, index) => book(index + 1));
    workRefIds = [];
    await renderPage();
    await waitFor(() => document.querySelector('[data-testid="ref-row-p130"]') !== null, 5000);
    expect(statValue('库中本数')).toBe('130');
    expect(poolRequests.map((item) => item.offset)).toEqual([0, 100]);
    expect(poolRequests.every((item) => item.limit === 100)).toBe(true);
  });

  it('一部作品都没有时照样列得全，只把挂载按钮收起来', async () => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), 'http://localhost');
      const path = url.pathname.replace(/^\/api\/v1/u, '');
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path === '/works') return json({ items: [], nextCursor: null });
      if (method === 'GET' && path === '/refs') return json({ items: initialPool(), total: 5, limit: 10 });
      return json({ items: [], nextCursor: null });
    }));
    await renderPage();
    await waitFor(() => document.querySelector('[data-testid="ref-row-p2"]') !== null);
    expect(statValue('库中本数')).toBe('5');
    expect(statValue('当前作品')).toBe('未选作品');
    expect(document.querySelector('[data-testid="ref-attach-p2"]')).toBeNull();
    expect(document.body.textContent).toContain('可挂载（需先有作品）');
  });

  it('挂载与解除挂载都只动挂载关系，不动库中的书', async () => {
    await renderPage();
    await waitFor(() => document.querySelector('[data-testid="ref-row-p2"]') !== null);
    await click(buttonByTestId('ref-attach-p2'));
    await waitFor(() => attachCalls.includes('p2'));
    await waitFor(() => (document.querySelector('[data-testid="ref-row-p2"]')?.textContent ?? '').includes('当前作品已挂'));
    expect(pool.map((item) => item.id)).toContain('p2');

    await click(buttonByTestId('ref-detach-p2'));
    await waitFor(() => detachCalls.includes('p2'));
    await waitFor(() => (document.querySelector('[data-testid="ref-row-p2"]')?.textContent ?? '').includes('挂到当前作品'));
  });

  it('按书名搜索走服务端过滤，清空后回到全量', async () => {
    await renderPage();
    await waitFor(() => document.querySelector('[data-testid="ref-row-p2"]') !== null);
    const input = document.querySelector<HTMLInputElement>('[data-testid="refs-search"]') as HTMLInputElement;
    await fill(input, '御兽');
    await click(buttonByTestId('refs-search-go'));
    await waitFor(() => document.querySelectorAll('[data-testid^="ref-row-"]').length === 1);
    expect(document.querySelector('[data-testid="ref-row-p2"]')).not.toBeNull();

    await click(buttonByTestId('refs-clear'));
    await waitFor(() => document.querySelectorAll('[data-testid^="ref-row-"]').length === 5);
    // 别的页面刚导入完，这一页要能手动重读
    await click(buttonByTestId('refs-reload'));
    await waitFor(() => document.querySelectorAll('[data-testid^="ref-row-"]').length === 5);
  });

  it('summarizePool：状态分档与字数/向量口径（纯函数）', () => {
    const rows: readonly PoolRefItem[] = [
      book(1),
      book(2, { status: 'failed' }),
      book(3, { status: 'parsing', wordCount: 9_999_999, vectorChunks: 9_999 }),
      book(4, { workCount: 2 }),
    ];
    expect(summarizePool(rows)).toEqual({
      total: 4,
      ready: 2,
      failed: 1,
      processing: 1,
      noVector: 0,
      words: 200_000,
      chapters: 200,
      vectors: 400,
      shared: 1,
    });
    expect(summarizePool([]).total).toBe(0);
  });

  it('P0-B：解析成功但零向量 ≠「解析 + 向量完成」', () => {
    const noVector = book(9, { status: 'ready', vectorChunks: 0 });
    expect(volumeOf([noVector]).noVector).toBe(1);
    expect(statusLabelOf(noVector)).toBe('已解析 · 未向量化');
    expect(needsVectors(noVector)).toBe(true);
    // 有向量的 ready 与其它状态文案不变
    expect(statusLabelOf(book(10))).toBe('解析 + 向量完成');
    expect(needsVectors(book(11, { status: 'parsing' }))).toBe(false);
    expect(statusLabelOf(book(12, { status: 'failed' }))).toBe('解析失败');
  });
});

function volumeOf(items: readonly PoolRefItem[]): ReturnType<typeof summarizePool> {
  return summarizePool(items);
}
