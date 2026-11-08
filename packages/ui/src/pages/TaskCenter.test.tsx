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
    return json({ items: [{ id: 'w1', title: '任务作品', genre: '悬疑', status: 'writing', targetLength: 800000, wordCount: 5200, chapterCount: 3, rowVersion: 0, createdAt: now, updatedAt: now }], nextCursor: null });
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
  // 其余任务的控制接口：批量操作一次会打多条，逐条列举会变成维护负担
  const control = /^\/tasks\/([^/]+)\/(pause|resume|cancel)$/u.exec(path);
  if (method === 'POST' && control !== null) {
    const id = control[1] ?? '';
    const action = control[2] ?? '';
    const nextStatus = action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'cancelled';
    tasks = tasks.map((task) => (task.id === id ? { ...task, status: nextStatus } : task));
    return json({ id, status: nextStatus });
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
      type: 'chapter_write_batch',
      status: 'running',
      workId: 'w1',
      workTitle: '任务作品',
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
      type: 'chapter_write_batch',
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
    // 任务中心默认列全库任务（不能只看当前作品，否则切书/在作品库打开就「看不到任务」）
    expect(
      requested.some((line) => line.startsWith('GET /tasks?limit=') && !line.includes('workId=')),
    ).toBe(true);
    // 跨作品列表必须能看出任务属于哪本书
    expect(document.querySelector('[data-testid="task-work-t-run"]')?.textContent).toContain('任务作品');
    expect(runningCard?.textContent).toContain('当前章：第 3 章');
    expect(runningCard?.textContent).toContain('已完成 5200 字');
    expect(runningCard?.textContent).toContain('进度 2/10');
    expect(document.querySelector('[data-testid="task-eta-t-run"]')?.textContent).toContain('约 5 分钟');

    const pausedCard = document.querySelector('[data-testid="task-card-t-paused"]');
    expect(document.querySelector('[data-testid="task-status-t-paused"]')?.textContent).toBe('已暂停');
    expect(document.querySelector('[data-testid="task-eta-t-paused"]')?.textContent).toContain('计算中');
    expect(pausedCard).not.toBeNull();
  });

  it('在跑的任务排在前面：已完成的默认折叠在「已结束」里，不把跑着的顶出首屏', async () => {
    // 服务端把已完成排在前面（列表按创建时间倒序时很常见），界面必须自己纠正
    tasks = [
      {
        id: 't-done',
        type: 'chapter_write_batch',
        status: 'completed',
        workTitle: '任务作品',
        doneUnits: 10,
        totalUnits: 10,
        currentChapterNo: 10,
        wordsDone: 20_000,
        remainingUnits: 0,
        etaMs: 0,
        etaReliable: true,
        errorCode: null,
        errorMessageJson: null,
        startedAt: now,
        pausedAt: null,
      },
      ...tasks,
    ];
    await renderApp();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="打开任务中心"]')?.click();
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="task-card-t-run"]') !== null, 8000);
    await waitFor(() => document.querySelector('[data-testid="task-card-t-done"]') !== null, 8000);

    const activeList = document.querySelector('[aria-label="进行中的任务列表"]');
    const settled = document.querySelector('details.task-section--settled') as HTMLDetailsElement | null;
    expect(activeList).not.toBeNull();
    expect(settled).not.toBeNull();
    // 默认收起：历史不该抢走首屏
    expect(settled?.open).toBe(false);
    expect(settled?.querySelector('summary')?.textContent).toContain('已结束');
    expect(settled?.querySelector('summary')?.textContent).toContain('1');
    // 已完成那张卡在 details 里，不在进行中列表里
    expect(activeList?.querySelector('[data-testid="task-card-t-done"]')).toBeNull();
    expect(settled?.querySelector('[data-testid="task-card-t-done"]')).not.toBeNull();
    // 进行中区在已结束区之前
    expect(
      activeList!.compareDocumentPosition(settled!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('全部暂停：只对执行体真会停的任务发请求，档案抽取这类不掺进来', async () => {
    const base = tasks[0] as Record<string, unknown>;
    tasks = [
      base,
      { ...base, id: 't-run2', doneUnits: 0, currentChapterNo: 4, wordsDone: 0 },
      // 档案抽取 pause:false —— 点了不会停，批量里必须排除
      { ...base, id: 't-ext', type: 'archive_extract', doneUnits: 3, totalUnits: 200 },
    ];
    await renderApp();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="打开任务中心"]')?.click();
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="task-card-t-run2"]') !== null, 8000);

    const pauseAll = document.querySelector<HTMLButtonElement>('[data-testid="task-pause-all"]');
    expect(pauseAll).not.toBeNull();
    // 只数「能暂停的」：2 个批量生成，不含档案抽取
    expect(pauseAll?.textContent).toContain('2');

    await act(async () => {
      pauseAll?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="task-status-t-run"]')?.textContent === '已暂停', 8000);
    await waitFor(() => document.querySelector('[data-testid="task-status-t-run2"]')?.textContent === '已暂停', 8000);
    expect(requested.some((line) => line === 'POST /tasks/t-run/pause')).toBe(true);
    expect(requested.some((line) => line === 'POST /tasks/t-run2/pause')).toBe(true);
    expect(requested.some((line) => line === 'POST /tasks/t-ext/pause')).toBe(false);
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
