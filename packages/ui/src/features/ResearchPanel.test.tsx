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
import { clearSettled, forgetInflight, inflightKey } from '../lib/inflight-task';

// act 环境声明：缺了它 React 会把 act 内的状态更新当副作用警告并可能不 flush
(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

vi.mock('../context', () => ({
  useToast: () => ({ notify: vi.fn() }),
}));

let root: Root | null = null;
let container: HTMLElement;

let researchEnabled = false;
let batch: Record<string, unknown> | null = null;
let suggestionQueries: string[] = [];
let verification: Record<string, unknown> | null = null;
const decideCalls: unknown[] = [];
const adoptCalls: string[] = [];
const startCalls: unknown[] = [];
const findingDecideCalls: unknown[] = [];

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
  // ── 二期：建议查询 + 核实模式 ──
  if (method === 'GET' && path === '/works/w1/research/suggestions') {
    return json({ queries: suggestionQueries });
  }
  if (method === 'GET' && path === '/works/w1/research-verification') {
    return json({ verification });
  }
  if (method === 'POST' && path === '/research-verifications/rv1/findings-decide') {
    findingDecideCalls.push(body);
    const decisions = (body?.['decisions'] ?? []) as readonly { assertionId: string; decision: string }[];
    verification = {
      ...(verification as Record<string, unknown>),
      findings: ((verification as Record<string, unknown>)['findings'] as Record<string, unknown>[]).map(
        (finding) => {
          const hit = decisions.find((decision) => decision.assertionId === finding['assertionId']);
          return hit === undefined ? finding : { ...finding, decision: hit.decision };
        },
      ),
    };
    return json({ findings: (verification as Record<string, unknown>)['findings'] });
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
  suggestionQueries = [];
  verification = null;
  decideCalls.length = 0;
  adoptCalls.length = 0;
  startCalls.length = 0;
  findingDecideCalls.length = 0;
  // inflight 登记是模块级单例：跨用例泄漏会让下一个用例「凭空生成中」（按钮全 disabled）
  for (const key of [inflightKey('outline-research', 'w1', 'batch'), inflightKey('outline-verify', 'w1', 'batch')]) {
    forgetInflight(key);
    clearSettled(key);
  }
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

  it('设定建议（二期）：chips 点击并入手写查询词', async () => {
    researchEnabled = true;
    suggestionQueries = ['唐代坊市', '长安城'];
    await render();
    const chipAt = (index: number): HTMLButtonElement | null =>
      container.querySelectorAll<HTMLButtonElement>('[data-testid="research-suggestions"] button')[index] ?? null;
    expect(chipAt(0)).not.toBeNull();
    await act(async () => {
      chipAt(0)!.click();
      await Promise.resolve();
    });
    await act(async () => {
      chipAt(1)!.click();
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="research-handwritten"]');
    expect(input!.value).toBe('唐代坊市，长安城');
  });

  it('核实发现（二期）：逐条裁决 apply 并回显已选态', async () => {
    researchEnabled = true;
    verification = {
      verificationId: 'rv1',
      taskId: null,
      outlineId: null,
      provider: 'bing-html',
      status: 'done',
      createdAt: now,
      assertions: [{ id: 'a0', text: '唐代长安城实行坊市分离' }],
      findings: [
        { assertionId: 'a0', verdict: 'inconsistent', evidence: '摘要称晚唐夜禁松动', sourceIdx: [0], decision: null },
      ],
      items: [{ idx: 0, query: '唐代坊市', title: '唐两京坊考', url: 'https://example.com/v', snippet: '坊市…' }],
    };
    await render();
    expect(container.textContent).toContain('唐代长安城实行坊市分离');
    expect(container.textContent).toContain('不一致');
    const applyButton = container.querySelector<HTMLButtonElement>('[data-testid="verify-decide-a0-apply"]');
    expect(applyButton).not.toBeNull();
    await act(async () => {
      applyButton!.click();
      await Promise.resolve();
    });
    expect(findingDecideCalls).toHaveLength(1);
    expect((findingDecideCalls[0] as { decisions: readonly { assertionId: string; decision: string }[] }).decisions).toEqual([
      { assertionId: 'a0', decision: 'apply' },
    ]);
    // 乐观回显：apply 按钮变主色（已选）
    const after = container.querySelector<HTMLButtonElement>('[data-testid="verify-decide-a0-apply"]');
    expect(after?.className).toContain('primary');
  });

  it('核实入口文案：明示不会自动改大纲', async () => {
    researchEnabled = true;
    await render();
    expect(container.querySelector('[data-testid="verify-section"]')?.textContent).toContain('不会自动改大纲');
  });
});
