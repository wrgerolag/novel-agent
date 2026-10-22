// @vitest-environment jsdom
/**
 * S2-UI-03：任务中心抽屉（当前章/字数/ETA、三键状态、重开浏览器恢复）。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

let root: Root | null = null;
const requested: string[] = [];
const now = new Date().toISOString();

let tasks: Record<string, unknown>[] = [];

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
  requested.push(`${method} ${path}${url.search}`);

  if (method === 'GET' && path === '/works') {
    return json({ items: [{ id: 'w1', title: '任务作品', genre: '悬疑', status: 'writing', targetLength: 800000, wordCountCached: 5200, chapterCountCached: 3, rowVersion: 0, createdAt: now, updatedAt: now }], nextCursor: null });
  }
  if (method === 'GET' && path === '/works/w1') {
    return json({ id: 'w1', title: '任务作品', genre: '悬疑', status: 'writing', targetLength: 800000, rowVersion: 0, createdAt: now, updatedAt: now });
  }
  if (method === 'GET' && path === '/works/w1/chapters') {
    return json({
      items: [{ id: 'c1', workId: 'w1', chapterNo: 1, volumeNo: 1, title: '雨停之后', orderIndex: 1, status: 'draft', currentVersionId: 'v1', adoptedVersionId: null, wordCount: 5200, rowVersion: 0, updatedAt: now }],
      nextCursor: null,
    });
  }
  if (method === 'GET' && path === '/chapters/c1') {
    return json({
      chapter: { id: 'c1', workId: 'w1', chapterNo: 1, volumeNo: 1, title: '雨停之后', orderIndex: 1, status: 'draft', currentVersionId: 'v1', adoptedVersionId: null, wordCount: 5200, rowVersion: 0, updatedAt: now },
      currentVersion: { id: 'v1', versionNo: 1, body: '断点草稿正文', wordCount: 5200, origin: 'ai', createdAt: now },
      meta: null,
    });
  }
  if (method === 'GET' && path === '/chapters/c1/revisions') return json({ items: [] });
  if (method === 'GET' && path === '/chapters/c1/review-snapshots') return json({ items: [] });
  if (method === 'GET' && path === '/works/w1/recovery-candidates') return json({ items: [] });
  if (method === 'GET' && path === '/works/w1/usage') {
    return json({
      totals: { tokensIn: 0, tokensOut: 0, cacheHitTokens: 0, cacheMissTokens: 0, costMicro: '0', calls: 0 },
      byRole: [],
      byModel: [],
      budget: { hasBudget: false, limitMicro: '0', usedMicro: '0', pct: 0, level: 'ok', action: 'warn', blockNew: false, alert80Sent: false, alert100Sent: false },
      cacheSavingsMicro: '0',
    });
  }
  if (method === 'GET' && path === '/tasks') return json({ items: tasks, nextCursor: null });
  if (method === 'POST' && path === '/tasks/t-run/pause') {
    tasks = tasks.map((task) => (task.id === 't-run' ? { ...task, status: 'paused' } : task));
    return json({ id: 't-run', status: 'paused' });
  }
  if (method === 'POST' && path === '/tasks/t-run/cancel') {
    tasks = tasks.map((task) => (task.id === 't-run' ? { ...task, status: 'cancelled' } : task));
    return json({ id: 't-run', status: 'cancelled' });
  }
  if (method === 'GET' && path === '/generations/g1') {
    return json({ id: 'g1', status: 'completed', version: { id: 'v1', versionNo: 1, wordCount: 5200 } });
  }
  return json({}, 404);
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor 超时');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function renderApp(): Promise<void> {
  window.location.hash = '#/works/w1/workspace';
  document.body.innerHTML = '<div id="root"></div>';
  const container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => document.querySelector('textarea[aria-label="章节正文"]') !== null);
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  localStorage.setItem('novel:lastWorkId', 'w1');
  requested.length = 0;
  tasks = [
    {
      id: 't-run',
      type: 'chapter_batch',
      status: 'running',
      doneUnits: 2,
      totalUnits: 10,
      currentUnit: 'ch-3',
      currentChapterNo: 3,
      wordsDone: 5200,
      remainingUnits: 8,
      etaMs: 300_000,
      etaReliable: true,
      errorCode: null,
      errorMessageJson: null,
      startedAt: now,
      pausedAt: null,
    },
    {
      id: 't-paused',
      type: 'chapter_batch',
      status: 'paused',
      doneUnits: 4,
      totalUnits: 10,
      currentUnit: 'ch-5',
      currentChapterNo: 5,
      wordsDone: 8600,
      remainingUnits: 6,
      etaMs: null,
      etaReliable: false,
      errorCode: null,
      errorMessageJson: null,
      startedAt: now,
      pausedAt: now,
    },
  ];
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('S2-UI-03 任务中心', () => {
  it('重开浏览器：草稿完整，任务卡显示执行中/当前章/字数/ETA，三键状态正确', async () => {
    await renderApp();
    // 模拟关闭后重新打开（重新挂载，全部状态来自服务端）
    await act(async () => {
      root?.unmount();
    });
    await renderApp();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]');
    expect(editor?.value).toBe('断点草稿正文');

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="打开任务中心"]')?.click();
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="task-card-t-run"]') !== null);

    const runningCard = document.querySelector('[data-testid="task-card-t-run"]');
    expect(document.querySelector('[data-testid="task-status-t-run"]')?.textContent).toBe('执行中');
    expect(runningCard?.textContent).toContain('当前章：第 3 章');
    expect(runningCard?.textContent).toContain('已完成 5200 字');
    expect(runningCard?.textContent).toContain('进度 2/10');
    expect(document.querySelector('[data-testid="task-eta-t-run"]')?.textContent).toContain('约 5 分钟');

    const pausedCard = document.querySelector('[data-testid="task-card-t-paused"]');
    expect(document.querySelector('[data-testid="task-status-t-paused"]')?.textContent).toBe('已暂停');
    expect(document.querySelector('[data-testid="task-eta-t-paused"]')?.textContent).toContain('计算中');
    expect(pausedCard).not.toBeNull();
  });

  it('暂停/继续/取消：按状态启用，操作后刷新状态', async () => {
    await renderApp();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="打开任务中心"]')?.click();
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="task-card-t-run"]') !== null);

    const runCard = document.querySelector('[data-testid="task-card-t-run"]') as HTMLElement;
    const pause = [...runCard.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === '暂停');
    const resume = [...runCard.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === '继续');
    expect(pause?.disabled).toBe(false);
    expect(resume?.disabled).toBe(true);

    await act(async () => {
      pause?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="task-status-t-run"]')?.textContent === '已暂停');
    const afterCard = document.querySelector('[data-testid="task-card-t-run"]') as HTMLElement;
    const resumeAfter = [...afterCard.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === '继续');
    const pauseAfter = [...afterCard.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === '暂停');
    expect(resumeAfter?.disabled).toBe(false);
    expect(pauseAfter?.disabled).toBe(true);
    expect(requested.some((line) => line === 'POST /tasks/t-run/pause')).toBe(true);
  });

  it('取消：执行中任务可取消，取消后取消键禁用', async () => {
    await renderApp();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="打开任务中心"]')?.click();
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="task-card-t-run"]') !== null);
    const runCard = document.querySelector('[data-testid="task-card-t-run"]') as HTMLElement;
    const cancel = [...runCard.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === '取消');
    expect(cancel?.disabled).toBe(false);
    await act(async () => {
      cancel?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="task-status-t-run"]')?.textContent === '已取消');
    const afterCard = document.querySelector('[data-testid="task-card-t-run"]') as HTMLElement;
    const cancelAfter = [...afterCard.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === '取消');
    expect(cancelAfter?.disabled).toBe(true);
  });
});
