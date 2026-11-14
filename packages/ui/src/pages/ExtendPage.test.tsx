// @vitest-environment jsdom
/**
 * 作品级「续写与仿写」页（B 项）。
 *
 * 这条页面的意义只有一个：离开新建向导之后还能回来落地、跑第二轮分析、换方案。
 * 所以这里断的是「两个面板都挂上了、读的是同一部作品」，不是面板内部行为。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExtendPage } from './ExtendPage';

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const now = new Date().toISOString();

let root: Root | null = null;
let container: HTMLElement;

function installFetch(): string[] {
  const paths: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api\/v1/u, '');
      paths.push(path);
      if (path === '/works/w1') {
        return json({
          id: 'w1',
          title: '夜航船续写',
          genre: null,
          status: 'writing',
          targetLength: null,
          wordCount: 0,
          chapterCount: 0,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        });
      }
      if (path === '/works/w1/refs') {
        return json({ items: [], count: 0, limit: 10, participating: 0, refCount: 3 });
      }
      if (path === '/works/w1/sequel') {
        return json({
          originKind: 'sequel',
          source: null,
          chapterCount: 0,
          maxChapterNo: 0,
          nextChapterNo: 1,
          analyzedThroughChapterNo: 0,
          summarizedChapters: 0,
          pendingSummaryChapters: 0,
          recap: null,
          threads: { total: 0, pending: 0 },
          lastRun: null,
        });
      }
      if (path === '/works/w1/fusion-plans') {
        return json({
          latest: null,
          adopted: null,
          effectiveRefIds: [],
          excluded: [],
          refCount: 3,
          imitationStrength: 'medium',
          attachedCount: 0,
        });
      }
      return json({});
    }),
  );
  return paths;
}

function mount(element: React.ReactElement): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(element);
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

describe('作品级续写与仿写页', () => {
  it('两个面板都挂上，并且都读同一部作品', async () => {
    const paths = installFetch();
    mount(<ExtendPage workId="w1" />);
    await flush();
    await flush();
    expect(document.body.textContent).toContain('《夜航船续写》');
    expect(document.body.textContent).toContain('续写：把这本书接着写下去');
    expect(document.body.textContent).toContain('仿写：先定融合方案，再生成大纲');
    // P2-6：两个入口不能再是一个按钮两种语义，各自要说清「落地正文」还是「写新故事」。
    expect(container.querySelector('[data-testid="extend-flow-sequel-hint"]')?.textContent).toContain('落地成本书的前文章节');
    expect(container.querySelector('[data-testid="extend-flow-imitation-hint"]')?.textContent).toContain('不落地原书正文');
    expect(paths).toContain('/works/w1/sequel');
    expect(paths).toContain('/works/w1/fusion-plans');
  });
});
