// @vitest-environment jsdom
/**
 * 大纲候选面板：生成 → 候选卡片 → 采用 → 大纲页刷新。
 * 只 mock fetch，不 mock api 模块（与现有 UI 测试同口径）。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import type { OutlineCandidateBatchView, OutlineView } from '../api/client';

let root: Root | null = null;
let container: HTMLElement;
let generated = false;
let outlines: OutlineView[] = [];
let batch: OutlineCandidateBatchView | null = null;
const selectCalls: unknown[] = [];
const startCalls: unknown[] = [];
/** /tasks/t1 的可控返回：默认「已完成」，新用例改成在跑/带错误码的暂停。 */
let taskStatus = 'completed';
let taskErrorCode: string | null = null;
let taskFailureReason: string | null = null;

const now = new Date().toISOString();
const prompt = '写一个档案员追查被机构篡改记忆的冷峻悬疑长篇。';

function l0Outline(status: OutlineView['status']): OutlineView {
  return {
    id: 'o-l0',
    workId: 'w1',
    level: 'L0',
    version: 1,
    status,
    parentId: null,
    payload: { genre: '悬疑', theme: '记忆与身份', centralConflict: '档案员追查记忆' },
    confirmedAt: null,
    invalidatedReason: null,
  };
}

function batchOf(): OutlineCandidateBatchView {
  return {
    id: 'b1',
    workId: 'w1',
    level: 'L0',
    kind: 'generate',
    parentOutlineId: null,
    baseOutlineId: null,
    prompt,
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
        angle: '稳健商业向',
        angleDirective: '主线清晰，节奏稳。',
        payload: { genre: '悬疑', theme: '主题甲', centralConflict: '档案员追查记忆', mainCharacters: ['林晚'] },
        chapters: [],
      },
      {
        ordinal: 2,
        angle: '冲突前置',
        angleDirective: '尽早引爆核心冲突。',
        payload: { genre: '悬疑', theme: '主题乙', centralConflict: '档案员被反追查', mainCharacters: ['林晚', '周沉'] },
        chapters: [],
      },
    ],
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function failure(code: string, message: string, status = 404): Response {
  return new Response(JSON.stringify({ code, data: null, message }), {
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
    return json({
      items: [
        {
          id: 'r1',
          title: '参考书甲',
          format: 'txt',
          sizeBytes: 100,
          wordCount: 1000,
          chapterCount: 3,
          excludedChapters: 0,
          status: 'ready',
          errorCode: null,
          createdAt: now,
          participate: true,
        },
      ],
    });
  }
  if (method === 'GET' && path === '/works/w1/outline-candidates') {
    return json({ batch: generated ? batch : null });
  }
  if (method === 'POST' && path === '/works/w1/outline-candidates') {
    startCalls.push(body);
    generated = true;
    batch = batchOf();
    return json({ batchId: 'b1', taskId: 't1' }, 202);
  }
  if (method === 'GET' && path === '/tasks/t1') {
    return json({
      task: {
        id: 't1',
        type: 'outline_candidates_generate',
        status: taskStatus,
        doneUnits: 1,
        totalUnits: 1,
        errorCode: taskErrorCode,
        errorMessageJson: taskFailureReason === null ? null : { failureReason: taskFailureReason },
      },
      steps: [],
    });
  }
  if (method === 'POST' && path === '/outline-candidate-batches/b1/select') {
    selectCalls.push(body);
    const ordinal = Number(body?.ordinal);
    batch = { ...batchOf(), status: 'selected', selectedOrdinal: ordinal, outlineId: 'o-l0' };
    outlines = [l0Outline('draft')];
    return json({ batch, outline: outlines[0] });
  }
  return failure('E_NOT_FOUND', `未覆盖的 mock 路由：${method} ${path}`);
});

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  generated = false;
  outlines = [];
  batch = null;
  selectCalls.length = 0;
  startCalls.length = 0;
  taskStatus = 'completed';
  taskErrorCode = null;
  taskFailureReason = null;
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

describe('大纲候选面板', () => {
  it('生成候选 → 采用第 2 份 → 大纲页出现 L0 草稿', async () => {
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.body.textContent?.includes('AI 生成候选大纲') === true);
    await waitFor(() => document.body.textContent?.includes('本次使用 1 本参考书') === true);

    await fill(document.querySelector<HTMLTextAreaElement>('#outline-candidate-prompt') as HTMLTextAreaElement, prompt);
    await click(byTestId('outline-candidate-generate'));
    expect(startCalls).toEqual([
      {
        level: 'L0',
        count: 3,
        prompt,
        refIds: ['r1'],
      },
    ]);

    await waitFor(() => document.body.textContent?.includes('候选 1 · 稳健商业向') === true);
    expect(document.body.textContent).toContain('候选 2 · 冲突前置');
    expect(document.body.textContent).toContain('已生成 2 份候选');

    await click(byTestId('outline-candidate-adopt-2'));
    await waitFor(() => document.body.textContent?.includes('本批已采用候选 2') === true);
    expect(selectCalls).toEqual([{ ordinal: 2 }]);
    await waitFor(() => document.body.textContent?.includes('L0 总纲 · 十字段') === true);
    expect(document.body.textContent).toContain('悬疑');
  });

  it('生成中切页再回来仍显示生成中；失败时把原因摆出来（不再让按钮悄悄复原）', async () => {
    taskStatus = 'running';
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.body.textContent?.includes('AI 生成候选大纲') === true);
    await waitFor(() => document.body.textContent?.includes('本次使用 1 本参考书') === true);
    await fill(
      document.querySelector<HTMLTextAreaElement>('#outline-candidate-prompt') as HTMLTextAreaElement,
      prompt,
    );
    await click(byTestId('outline-candidate-generate'));

    // 只 POST 一次、不 await 到底：按钮立刻进入「生成中」
    expect(startCalls).toHaveLength(1);
    await waitFor(() => byTestId('outline-candidate-generate').textContent === '生成中…');

    // 组件卸载再挂（作者切页再回来）：进度不随组件消失
    act(() => root?.unmount());
    root = null;
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.body.textContent?.includes('AI 生成候选大纲') === true);
    expect(byTestId('outline-candidate-generate').textContent).toBe('生成中…');
    expect(byTestId('outline-candidate-generate').hasAttribute('disabled')).toBe(true);
    expect(document.body.textContent).toContain('切页或刷新都不会中断');

    // 引擎把单元失败标成 paused + 错误码：那是失败不是「暂停中」，必须把原因露出来
    taskStatus = 'paused';
    taskErrorCode = 'E_TASK_UNIT_FAILED';
    taskFailureReason = '候选生成全部失败：稳健商业向：模型 glm-5.3 正文为空，但收到 6919 字思考内容';
    await waitFor(() => document.body.textContent?.includes('6919') === true, 12_000);
    await waitFor(() => byTestId('outline-candidate-generate').textContent === '生成 3 份候选', 12_000);
    expect(document.body.textContent).toContain('上次生成没有完成');
  });

  it('部分失败要摆出来：批次只留 1 份候选，另一个角度的原因写在 source.failures', async () => {
    generated = true;
    const base = batchOf();
    batch = {
      ...base,
      source: { failures: ['冲突前置：L0 缺少字段：pacing'] },
      candidates: [base.candidates[0]!],
    };
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.body.textContent?.includes('AI 生成候选大纲') === true);
    await waitFor(() => document.body.textContent?.includes('另有 1 份失败') === true);
    expect(document.body.textContent).toContain('缺少字段：pacing');
    expect(document.body.textContent).toContain('候选 1 · 稳健商业向');
  });
});