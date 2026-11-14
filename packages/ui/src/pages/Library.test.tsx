// @vitest-environment jsdom
/**
 * 作品库：状态徽章与「标记完成 / 重新打开」，以及 1.1 的派生统计显示。
 *
 * 为什么单独开这个文件：作品状态机接线之前，works.status 只可能是 draft/archived，
 * 徽章、书脊配色、「进行中」计数全在读永远不变的值；字数与章数读的是两个没有任何写入方
 * 的缓存列（迁移 0050 已删列）。这两件事的判定都在服务端，界面这边要钉的是
 * 「读到了就显示对、点了动作就真的换状态」——所以必须走真实 fetch mock，不 mock client。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

const now = new Date().toISOString();

let root: Root | null = null;
let workStatus = 'writing';
let workWordCount = 95459;
/** 创作口径（作品卡徽标）：文风预设与生成档位，用例按需改写。 */
let workStylePreset: string | null = null;
let workBeatMode: 'direct' | 'refined' = 'direct';
const stageCalls: string[] = [];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function workItem(): Record<string, unknown> {
  return {
    id: 'w1',
    title: '雾港来信',
    genre: '悬疑',
    status: workStatus,
    targetLength: 200000,
    wordCount: workWordCount,
    chapterCount: 30,
    rowVersion: 4,
    // 创作口径（作品卡徽标）：列表 API 现在带出每本的文风预设与生成档位
    stylePreset: workStylePreset,
    beatMode: workBeatMode,
    createdAt: now,
    updatedAt: now,
  };
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';

  if (method === 'GET' && path === '/works') {
    return json({ items: [workItem()], nextCursor: null });
  }
  if (method === 'POST' && path === '/works/w1/complete') {
    stageCalls.push('complete');
    workStatus = 'completed';
    return json(workItem());
  }
  if (method === 'POST' && path === '/works/w1/reopen') {
    stageCalls.push('reopen');
    workStatus = 'writing';
    return json(workItem());
  }
  // 未覆盖的路由一律暴露出来：漏 mock 会让断言挂在「找不到」而不是静默通过
  return new Response(
    JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未 mock 的路由：${method} ${path}` }),
    { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } },
  );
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

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  localStorage.setItem('novel:lastWorkId', 'w1');
  workStatus = 'writing';
  workWordCount = 95459;
  workStylePreset = null;
  workBeatMode = 'direct';
  stageCalls.length = 0;
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  window.location.hash = '#/works';
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
});

describe('作品库状态动作', () => {
  it('作品卡直接显示创作口径徽标：直出档 + 未配文风（amber 提示）', async () => {
    await act(async () => {
      root = createRoot(document.querySelector('#root') as HTMLElement);
      root.render(<App />);
    });
    await waitFor(() => document.querySelector('[data-testid="page-library"]') !== null);
    await waitFor(() => document.body.textContent?.includes('直出档') === true);
    expect(document.body.textContent).toContain('未配文风');
  });

  it('配了文风预设的作品卡显示预设名；精修档徽标', async () => {
    workStylePreset = 'fanqie';
    workBeatMode = 'refined';
    await act(async () => {
      root = createRoot(document.querySelector('#root') as HTMLElement);
      root.render(<App />);
    });
    await waitFor(() => document.querySelector('[data-testid="page-library"]') !== null);
    await waitFor(() => document.body.textContent?.includes('精修档') === true);
    expect(document.body.textContent).toContain('番茄短句流');
    expect(document.body.textContent).not.toContain('未配文风');
  });

  it('创作中的作品显示「创作中」并给「标记完成」；点完变成「已完成」并给「重新打开」', async () => {
    await act(async () => {
      root = createRoot(document.querySelector('#root') as HTMLElement);
      root.render(<App />);
    });
    await waitFor(() => document.querySelector('[data-testid="page-library"]') !== null);
    await waitFor(() => document.body.textContent?.includes('创作中') === true);

    expect(buttonByTestId('work-complete-w1').textContent).toBe('标记完成');

    await click(buttonByTestId('work-complete-w1'));
    await waitFor(() => document.body.textContent?.includes('已完成') === true);
    expect(stageCalls).toEqual(['complete']);

    // 「重新打开」只在已完成时出现——两个动作不并存，避免用户点了互相抵消
    expect(document.querySelector('[data-testid="work-complete-w1"]')).toBeNull();
    await click(buttonByTestId('work-reopen-w1'));
    await waitFor(() => document.body.textContent?.includes('创作中') === true);
    expect(stageCalls).toEqual(['complete', 'reopen']);
  });

  it('字数与章数走服务端派生值：30 章 95459 字显示 9.5 万字 / 30 章，进度按 47.7%', async () => {
    await act(async () => {
      root = createRoot(document.querySelector('#root') as HTMLElement);
      root.render(<App />);
    });
    await waitFor(() => document.querySelector('[data-testid="page-library"]') !== null);
    await waitFor(() => document.body.textContent?.includes('30 章') === true);

    const meta = document.querySelector('.book-meta')?.textContent ?? '';
    expect(meta).toContain('9.5 万字');
    expect(meta).toContain('30 章');
    // 缓存列失真时这里会显示 0%（0050 之前的真实现场），所以进度条是这条修复的可见证据
    expect(document.body.textContent).toContain('48%');

    workWordCount = 0;
    await click(buttonByTestId('work-complete-w1'));
    await waitFor(() => document.body.textContent?.includes('0%') === true);
  });
});
