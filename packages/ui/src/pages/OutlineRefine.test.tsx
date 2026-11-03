// @vitest-environment jsdom
/**
 * AI 修改/细化/展开面板：反馈 → 候选 → 结构化 diff/展开预览 → 采用新草稿。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import type { OutlineCandidateBatchView, OutlineDetailView, OutlineView } from '../api/client';

let root: Root | null = null;
let container: HTMLElement;
let generated = false;
let refinementSelected = false;
let expanded = false;
let expansionSelected = false;
let outlines: OutlineView[] = [];
let detail: OutlineDetailView;
const refineCalls: unknown[] = [];
const expandCalls: unknown[] = [];
const selectCalls: unknown[] = [];

const now = new Date().toISOString();
const feedback = '把主题改得更冷峻，并补强第一章的钩子。';

function l0Outline(): OutlineView {
  return {
    id: 'o-l0',
    workId: 'w1',
    level: 'L0',
    version: 1,
    status: 'confirmed',
    parentId: null,
    payload: { genre: '悬疑', theme: '记忆与身份', centralConflict: '档案员追查记忆', mainCharacters: ['林晚'] },
    confirmedAt: now,
    invalidatedReason: null,
  };
}

function batchOf(): OutlineCandidateBatchView {
  return {
    id: 'b-ref',
    workId: 'w1',
    level: 'L0',
    kind: 'refine',
    parentOutlineId: null,
    baseOutlineId: 'o-l0',
    prompt: feedback,
    source: { warnings: ['保留了原有结局方向。'] },
    status: 'proposed',
    selectedOrdinal: null,
    outlineId: null,
    taskId: null,
    createdAt: now,
    updatedAt: now,
    candidates: [
      {
        ordinal: 1,
        angle: '修改并细化',
        angleDirective: '落实建议，并在当前层级内补足细节。',
        payload: {
          genre: '悬疑',
          theme: '记忆与身份·修订',
          centralConflict: '档案员追查被篡改的记忆',
          mainCharacters: ['林晚', '周沉'],
        },
        chapters: [],
      },
    ],
  };
}

function l1Outline(): OutlineView {
  return {
    id: 'o-l1',
    workId: 'w1',
    level: 'L1',
    version: 1,
    status: 'draft',
    parentId: 'o-l0',
    payload: { volumes: [{ no: 1, title: '第一卷', chapterFrom: 1, chapterTo: 12 }] },
    confirmedAt: null,
    invalidatedReason: null,
  };
}

function expansionBatchOf(): OutlineCandidateBatchView {
  return {
    id: 'b-exp',
    workId: 'w1',
    level: 'L1',
    kind: 'expand',
    parentOutlineId: 'o-l0',
    baseOutlineId: 'o-l0',
    prompt: '先交代档案馆规则。',
    source: {},
    status: 'proposed',
    selectedOrdinal: null,
    outlineId: null,
    taskId: null,
    createdAt: now,
    updatedAt: now,
    candidates: [
      {
        ordinal: 1,
        angle: '展开到 L1 卷纲',
        angleDirective: '按上级大纲与补充建议展开',
        payload: {
          volumes: [
            { no: 1, title: '第一卷', coreEvent: '档案出现', chapterFrom: 1, chapterTo: 12, goal: '建立悬念' },
          ],
        },
        chapters: [],
      },
    ],
  };
}

function json(data: unknown, status = 200): Response {  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works/w1/outlines') return json({ items: outlines });
  if (method === 'GET' && path === '/works/w1/refs') {
    return json({ items: [{ id: 'r1', title: '参考书甲', format: 'txt', sizeBytes: 1, wordCount: 100, chapterCount: 1, excludedChapters: 0, status: 'ready', errorCode: null, createdAt: now, participate: true }] });
  }
  if (method === 'GET' && path === '/works/w1/outline-candidates') return json({ batch: null });
  if (method === 'GET' && path === '/outlines/o-l0') return json(detail);
  if (method === 'GET' && path === '/outlines/o-l0/refinements') {
    return json({
      batch: generated
        ? refinementSelected
          ? { ...batchOf(), status: 'selected', selectedOrdinal: 1, outlineId: 'o-l0' }
          : batchOf()
        : null,
    });
  }
  if (method === 'POST' && path === '/outlines/o-l0/refine') {
    refineCalls.push(body);
    generated = true;
    return json({ batchId: 'b-ref', taskId: 't-ref' }, 202);
  }
  if (method === 'GET' && path === '/tasks/t-ref') {
    return json({ task: { id: 't-ref', type: 'outline_refine_generate', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null }, steps: [] });
  }
  if (method === 'GET' && path === '/outlines/o-l0/expansions') {
    return json({
      batch: expanded
        ? expansionSelected
          ? { ...expansionBatchOf(), status: 'selected', selectedOrdinal: 1, outlineId: 'o-l1' }
          : expansionBatchOf()
        : null,
    });
  }
  if (method === 'POST' && path === '/outlines/o-l0/expand') {
    expandCalls.push(body);
    expanded = true;
    return json({ batchId: 'b-exp', taskId: 't-exp' }, 202);
  }
  if (method === 'GET' && path === '/tasks/t-exp') {
    return json({ task: { id: 't-exp', type: 'outline_expand_generate', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null }, steps: [] });
  }
  if (method === 'GET' && path === '/outlines/o-l1') {
    return json({ ...l1Outline(), chapters: [] });
  }
  if (method === 'GET' && path === '/outlines/o-l1/refinements') return json({ batch: null });
  if (method === 'GET' && path === '/outlines/o-l1/expansions') return json({ batch: null });
  if (method === 'POST' && path === '/outline-candidate-batches/b-exp/select') {
    selectCalls.push(body);
    expansionSelected = true;
    outlines = [l0Outline(), l1Outline()];
    return json({
      batch: { ...expansionBatchOf(), status: 'selected', selectedOrdinal: 1, outlineId: 'o-l1' },
      outline: l1Outline(),
    });
  }
  if (method === 'POST' && path === '/outline-candidate-batches/b-ref/select') {
    selectCalls.push(body);
    refinementSelected = true;
    const revised: OutlineView = {
      ...l0Outline(),
      status: 'draft',
      confirmedAt: null,
      payload: { ...l0Outline().payload, theme: '记忆与身份·修订' },
    };
    outlines = [revised];
    detail = { ...revised, chapters: [] };
    return json({ batch: { ...batchOf(), status: 'selected', selectedOrdinal: 1, outlineId: 'o-l0' }, outline: revised });
  }
  return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未覆盖 ${method} ${path}` }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
});

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  generated = false;
  refinementSelected = false;
  expanded = false;
  expansionSelected = false;
  outlines = [l0Outline()];
  detail = { ...l0Outline(), chapters: [] };
  refineCalls.length = 0;
  expandCalls.length = 0;
  selectCalls.length = 0;
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flush(ms = 10): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await flush(20);
  }
}

async function fill(input: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

async function renderApp(hash: string): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {
    window.location.hash = hash;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await flush();
}

function byTestId(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (element === null) throw new Error(`找不到 data-testid=${id}`);
  return element;
}

async function changeSelect(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  await act(async () => {
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

describe('AI 修改/细化/展开面板', () => {
  it('提交建议 → 显示 diff → 采用后大纲变为修订版草稿', async () => {
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.body.textContent?.includes('AI 修改、细化与展开') === true);
    await waitFor(() => document.body.textContent?.includes('当前 L0 总纲 v1') === true);

    await fill(document.querySelector<HTMLTextAreaElement>('#outline-refine-feedback') as HTMLTextAreaElement, feedback);
    await click(byTestId('outline-refine-generate'));
    expect(refineCalls).toEqual([{ feedback, mode: 'elaborate', refIds: ['r1'] }]);

    await waitFor(() => document.body.textContent?.includes('修订候选 · 修改并细化') === true);
    expect(document.body.textContent).toContain('改动');
    expect(document.body.textContent).toContain('记忆与身份·修订');
    expect(document.body.textContent).toContain('保留了原有结局方向。');

    await click(byTestId('outline-refine-adopt'));
    await waitFor(() => document.body.textContent?.includes('本修订稿已采用') === true);
    expect(selectCalls).toEqual([{ ordinal: 1 }]);
    await waitFor(() => document.body.textContent?.includes('记忆与身份·修订') === true);
  });

  it('已确认 L0 展开到 L1：预览卷纲 → 采用生成 L1 草稿', async () => {
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.body.textContent?.includes('AI 修改、细化与展开') === true);
    await waitFor(() => document.body.textContent?.includes('当前 L0 总纲 v1') === true);

    await changeSelect(
      document.querySelector<HTMLSelectElement>('#outline-refine-intent') as HTMLSelectElement,
      'expand',
    );
    await waitFor(() => document.body.textContent?.includes('从已确认的 L0 总纲 展开到 L1 卷纲') === true);
    await fill(
      document.querySelector<HTMLTextAreaElement>('#outline-refine-feedback') as HTMLTextAreaElement,
      '先交代档案馆规则。',
    );
    await click(byTestId('outline-refine-generate'));
    expect(expandCalls).toEqual([{ feedback: '先交代档案馆规则。', refIds: ['r1'] }]);

    await waitFor(() => document.body.textContent?.includes('展开候选 · 展开到 L1 卷纲') === true);
    expect(document.body.textContent).toContain('第一卷');
    expect(document.body.textContent).toContain('建立悬念');

    await click(byTestId('outline-refine-adopt'));
    await waitFor(() => selectCalls.length === 1);
    expect(selectCalls).toEqual([{ ordinal: 1 }]);
    await waitFor(() => document.body.textContent?.includes('L1 卷纲') === true);
  });
});
