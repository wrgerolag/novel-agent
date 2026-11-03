// @vitest-environment jsdom
/**
 * 当前作品被界面之外删掉时，页面自己换回一本活作品（不再钉着「作品不存在」）。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

const now = new Date().toISOString();

let root: Root | null = null;
let container: HTMLElement;
const requested: string[] = [];

function json(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function workMissing(workId: string): Response {
  return new Response(
    JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `作品 ${workId} 不存在` }),
    { status: 404, headers: { 'content-type': 'application/json' } },
  );
}

function material(index: number, workId: string): Record<string, unknown> {
  return {
    id: `m${String(index)}`,
    workId,
    kind: 'idea',
    title: `素材 ${String(index)}`,
    content: '玉佩内侧的编号被人用指甲反复磨过。',
    tags: ['道具'],
    source: null,
    createdAt: now,
    updatedAt: now,
  };
}

const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  requested.push(path);
  if (path === '/works') return json({ items: [{ id: 'live-1', title: '活作品' }], nextCursor: null });
  const materials = /^\/works\/([^/]+)\/materials$/u.exec(path);
  if (materials !== null) {
    const workId = materials[1] as string;
    return workId === 'live-1'
      ? json({ items: [material(1, workId)], nextCursor: null })
      : workMissing(workId);
  }
  return workMissing(path);
});

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitForWorkId(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitFor 超时：请求序列 ${requested.join(' , ')}`);
    await flush(25);
  }
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  localStorage.clear();
  requested.length = 0;
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('死作品 id 自愈', () => {
  it('路由带着已删作品进来：换成作品库第一本，并把 lastWorkId 改写', async () => {
    localStorage.setItem('novel:lastWorkId', 'dead-1');
    container = document.getElementById('root') as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(<App />);
    });
    await act(async () => {
      window.location.hash = '#/materials/dead-1';
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await waitForWorkId(() => document.querySelectorAll('[data-testid="material-item"]').length === 1);
    expect(localStorage.getItem('novel:lastWorkId')).toBe('live-1');
    expect(document.body.textContent).not.toContain('作品不存在');
  });

  it('lastWorkId 是死 id 且没有路由 id：同样回落到活作品', async () => {
    localStorage.setItem('novel:lastWorkId', 'dead-2');
    container = document.getElementById('root') as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      window.location.hash = '#/materials';
      root?.render(<App />);
    });
    await flush(40);
    // 首屏仍会拿 dead-2 试一次（不预检、保持原有首帧时序），404 之后换成列表第一本
    await waitForWorkId(() => requested.includes('/works/live-1/materials'));
    expect(localStorage.getItem('novel:lastWorkId')).toBe('live-1');
  });
});
