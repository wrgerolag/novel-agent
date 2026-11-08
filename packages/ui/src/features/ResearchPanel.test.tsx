// @vitest-environment jsdom
/**
 * 查资料面板（FR-24）核心交互：开关 → 触发 → 裁决 → 采纳。
 * 只 mock fetch 与 useToast，不 mock api 模块（与现有 UI 测试同口径）。
 * 红线断言：出域告知行必须存在——作者永远看得到「查询关键词会发送至搜索服务商」。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResearchPanel } from './ResearchPanel';

vi.mock('../context', () => ({
  useToast: () => ({ notify: vi.fn() }),
}));

let root: Root | null = null;
let container: HTMLElement;

let researchEnabled = false;
let batch: Record<string, unknown> | null = null;
const decideCalls: unknown[] = [];
const adoptCalls: string[] = [];
const startCalls: unknown[] = [];

const now = new Date().toISOString();

function settingsPayload(): Record<string, unknown> {
  return {
    workId: 'w1',
    refCount: 3,
    imitationStrength: 'medium',
    autonomyMode: 'auto_after_outline',
    autoRevise: true,
    embeddingMode: 'remote',
    researchEnabled,
  };
}

function providersPayload(): Record<string, unknown> {
  return {
    selected: 'bing-html',
    defaultProvider: 'bing-html',
    items: [
      { provider: 'bing-html', label: 'Bing 搜索（免 Key）', requiresKey: false, hasKey: false, keyLast4: null },
      { provider: 'baidu-html', label: '百度搜索（免 Key 备用）', requiresKey: false, hasKey: false, keyLast4: null },
      { provider: 'tavily', label: 'Tavily（需要 Key）', requiresKey: true, hasKey: false, keyLast4: null },
    ],
  };
}

function adoptedBatch(): Record<string, unknown> {
  return {
    batchId: 'rb1',
    status: 'adopted',
    taskId: null,
    provider: 'bing-html',
    queries: ['唐代长安城 坊市制度'],
    fingerprint: 'fp',
    brief: {
      topics: [
        {
          topic: '唐代坊市',
          facts: [
            { fact: '长安城实行坊市分离，夜禁后不得上街。', sourceIdx: [0], contested: false },
            { fact: '有说法称晚唐夜禁执行已经松动。', sourceIdx: [0], contested: true },
          ],
        },
      ],
    },
    adoptedAt: now,
    createdAt: now,
    items: [
      { idx: 0, query: '唐代长安城 坊市制度', title: '唐两京坊考', url: 'https://example.com/a', snippet: '坊市分离…', kept: true },
    ],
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
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works/w1/settings') return json(settingsPayload());
  if (method === 'GET' && path === '/works/w1/research') return json({ batch });
  if (method === 'GET' && path === '/settings/research-providers') return json(providersPayload());
  if (method === 'PATCH' && path === '/works/w1/settings') {
    researchEnabled = body?.['researchEnabled'] === true;
    return json({ settings: settingsPayload(), effectiveFrom: '后续章节' });
  }
  if (method === 'POST' && path === '/works/w1/research') {
    startCalls.push(body);
    return json({ batchId: 'rb2', taskId: 't-research' }, 202);
  }
  if (method === 'POST' && path === '/research-batches/rb1/items-decide') {
    decideCalls.push(body);
    return json({ items: body?.['decisions'] ?? [] });
  }
  if (method === 'POST' && path === '/research-batches/rb1/adopt') {
    adoptCalls.push('rb1');
    batch = { ...adoptedBatch() };
    return json({ batch: { batchId: 'rb1', status: 'adopted', brief: null, adoptedAt: now } });
  }
  return json({ code: 'E_NOT_FOUND', data: null, message: `未模拟：${method} ${path}` }, 404);
});

async function render(): Promise<void> {
  await act(async () => {
    root?.render(<ResearchPanel workId="w1" />);
  });
  // 放行挂载后的 load()
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  researchEnabled = false;
  batch = null;
  decideCalls.length = 0;
  adoptCalls.length = 0;
  startCalls.length = 0;
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container.remove();
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ResearchPanel（FR-24）', () => {
  it('开关关闭：只显示关闭说明，没有查资料按钮', async () => {
    await render();
    expect(container.textContent).toContain('已关闭');
    expect(container.querySelector('[data-testid="research-start"]')).toBeNull();
  });

  it('开关打开：出现查资料按钮与出域告知；手写查询词随触发发出', async () => {
    researchEnabled = true;
    await render();
    const start = container.querySelector('[data-testid="research-start"]');
    expect(start).not.toBeNull();
    expect(container.querySelector('[data-testid="research-egress-note"]')?.textContent).toContain(
      '查询关键词会发送至搜索服务商',
    );
    const input = container.querySelector<HTMLInputElement>('[data-testid="research-handwritten"]');
    expect(input).not.toBeNull();
    // React 受控 input：走原生 setter 触发 onChange（直接 dispatchEvent 不改 React 状态）
    const setInputValue = (element: HTMLInputElement, value: string): void => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      setInputValue(input!, '唐代坊市制度， 夜禁');
    });
    await act(async () => {
      (container.querySelector('[data-testid="research-start"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(startCalls).toHaveLength(1);
    expect((startCalls[0] as Record<string, unknown>)['queries']).toEqual(['唐代坊市制度', '夜禁']);
  });

  it('有已采纳批：显示简报预览、有争议徽标与来源链接（noopener）', async () => {
    researchEnabled = true;
    batch = adoptedBatch();
    await render();
    expect(container.textContent).toContain('唐代坊市');
    expect(container.textContent).toContain('夜禁后不得上街');
    expect(container.textContent).toContain('有争议');
    const link = container.querySelector<HTMLAnchorElement>('a[href="https://example.com/a"]');
    expect(link).not.toBeNull();
    expect(link!.rel).toContain('noopener');
  });

  it('待裁决批：展开来源清单后取消勾选某条会发 keep=false 的裁决', async () => {
    researchEnabled = true;
    batch = { ...adoptedBatch(), status: 'pending', adoptedAt: null };
    await render();
    // 来源清单默认折叠，先展开
    const expand = container.querySelector<HTMLButtonElement>('[data-testid="research-items-toggle"]');
    expect(expand).not.toBeNull();
    await act(async () => {
      expand!.click();
      await Promise.resolve();
    });
    const toggle = container.querySelector<HTMLInputElement>('[data-testid="research-item-0"]');
    expect(toggle).not.toBeNull();
    expect(toggle!.checked).toBe(true);
    await act(async () => {
      toggle!.click();
      await Promise.resolve();
    });
    expect(decideCalls).toHaveLength(1);
    expect((decideCalls[0] as { decisions: readonly { idx: number; kept: boolean }[] }).decisions).toEqual([
      { idx: 0, kept: false },
    ]);
  });

  it('待裁决批有简报：采纳按钮调用 adopt 接口', async () => {
    researchEnabled = true;
    batch = { ...adoptedBatch(), status: 'pending', adoptedAt: null };
    await render();
    const adoptButton = container.querySelector<HTMLButtonElement>('[data-testid="research-adopt"]');
    expect(adoptButton).not.toBeNull();
    await act(async () => {
      adoptButton!.click();
      await Promise.resolve();
    });
    expect(adoptCalls).toEqual(['rb1']);
  });
});
