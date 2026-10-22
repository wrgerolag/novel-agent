// @vitest-environment jsdom
/**
 * S2-UI-02 提示词管理：L1–L7 版本列表 / 对比 / 回滚 / 纯净拦截高亮 / A-B 并排选用。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

let root: Root | null = null;
const requested: string[] = [];
const now = new Date().toISOString();

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function errorJson(code: string, message: string, detail: unknown, status = 422): Response {
  return new Response(JSON.stringify({ code, message, detail }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function version(layer: string, no: number): Record<string, unknown> {
  return {
    id: `v-${layer}-${String(no)}`,
    templateId: `t-${layer}`,
    versionNo: no,
    content: `${layer} v${String(no)} 内容\n第二行`,
    contentHash: `hash-${layer}-${String(no)}`,
    purityResult: null,
    createdBy: 'user',
    createdAt: now,
  };
}

const promptState: { currentL4: string } = { currentL4: 'v-L4-2' };

function prompts(): readonly Record<string, unknown>[] {
  return (['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'] as const).map((layer) => {
    const versions = layer === 'L4' ? [version('L4', 2), version('L4', 1)] : [version(layer, 1)];
    const current = layer === 'L4' ? promptState.currentL4 : versions[0]?.id;
    return {
      id: `t-${layer}`,
      layer,
      key: `${layer}.demo`,
      name: `${layer} 模板`,
      scope: 'global',
      workId: null,
      status: 'active',
      currentVersionId: current,
      currentVersion: versions.find((item) => item.id === current) ?? null,
      versions,
    };
  });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
  requested.push(`${method} ${path}`);

  if (method === 'GET' && path === '/settings') return json({ exfiltrationAck: true, models: {} });
  if (method === 'GET' && path === '/models') return json({ items: [] });
  if (method === 'GET' && path === '/works/w1/settings') {
    return json({ workId: 'w1', refCount: 3, imitationStrength: 'medium', autonomyMode: 'auto_after_outline', autoRevise: true, embeddingMode: 'local' });
  }
  if (method === 'GET' && path === '/works/w1/pipeline') {
    return json({
      config: { roles: { memory: null, writer: null, auditor: null }, mode: 'per_chapter', checkpointEvery: 5, auditEvery: 10, postAudit: false, memoryCostCapMicro: '300000' },
      roles: {
        memory: { modelId: null, modelName: null, ready: false, missingCapabilities: [] },
        writer: { modelId: null, modelName: null, ready: false, missingCapabilities: [] },
        auditor: { modelId: null, modelName: null, ready: false, missingCapabilities: [] },
      },
      warnings: [],
      memoryInterval: 1,
      auditInterval: 10,
    });
  }
  if (method === 'GET' && path === '/works/w1') {
    return json({ id: 'w1', title: '提示词作品', genre: '悬疑', status: 'writing', targetLength: 800000, rowVersion: 0, createdAt: now, updatedAt: now });
  }
  if (method === 'GET' && path === '/works/w1/chapters') {
    return json({
      items: [
        { id: 'c1', workId: 'w1', chapterNo: 1, volumeNo: 1, title: '雨停之后', orderIndex: 1, status: 'draft', currentVersionId: 'v1', adoptedVersionId: null, wordCount: 100, rowVersion: 0, updatedAt: now },
      ],
      nextCursor: null,
    });
  }
  if (method === 'GET' && path === '/works/w1/prompts') return json({ items: prompts() });
  if (method === 'POST' && path === '/prompt-templates/t-L4/versions') {
    if (typeof body?.content === 'string' && body.content.includes('过滤敏感内容')) {
      return errorJson('E_PROMPT_PURITY', '提示词包含审核/合规类指令，已阻止保存（EX-17）', {
        violations: [{ ruleId: 'PURITY_AUDIT', message: '出现内容审核指令', span: [0, 6], excerpt: '过滤敏感内容' }],
      });
    }
    return json({ templateId: 't-L4', version: { id: 'v-L4-3', versionNo: 3, contentHash: 'h3', createdAt: now } }, 201);
  }
  if (method === 'POST' && path === '/prompt-templates/t-L4/rollback') {
    promptState.currentL4 = String(body?.versionId ?? 'v-L4-1');
    return json({ id: 't-L4', key: 'L4.demo', layer: 'L4', currentVersionId: promptState.currentL4 });
  }
  if (method === 'POST' && path === '/chapters/c1/ab-tests') {
    return json({ abTestId: 'ab1', taskId: 'task-ab' }, 202);
  }
  if (method === 'GET' && path === '/tasks/task-ab') {
    return json({ task: { id: 'task-ab', type: 'prompt_ab', status: 'completed', doneUnits: 2, totalUnits: 2, errorCode: null, errorMessageJson: null }, steps: [] });
  }
  if (method === 'GET' && path === '/ab-tests/ab1') {
    return json({
      abTest: { id: 'ab1', chapterId: 'c1', versionA: 'v-L4-2', versionB: 'v-L4-1', resultAGenerationId: 'gA', resultBGenerationId: 'gB', chosen: null, reason: null, createdAt: now },
      a: { generationId: 'gA', status: 'completed', versionId: 'verA', versionNo: 1, body: '甲版本正文', costMicro: '1000' },
      b: { generationId: 'gB', status: 'completed', versionId: 'verB', versionNo: 2, body: '乙版本正文', costMicro: '1000' },
      promptA: { id: 'v-L4-2', versionNo: 2, content: 'L4 v2 内容' },
      promptB: { id: 'v-L4-1', versionNo: 1, content: 'L4 v1 内容' },
    });
  }
  if (method === 'POST' && path === '/ab-tests/ab1/choose') {
    return json({ adoptedVersionId: 'verA', abTest: { id: 'ab1', chosen: body?.chosen === 'b', reason: null } });
  }
  return json({}, 404);
});

async function fill(input: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor 超时');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

function button(text: string): HTMLButtonElement {
  const hit = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === text,
  );
  if (hit === undefined) throw new Error(`找不到按钮：${text}`);
  return hit;
}

beforeEach(async () => {
  vi.stubGlobal('fetch', fetchMock);
  localStorage.setItem('novel:lastWorkId', 'w1');
  requested.length = 0;
  promptState.currentL4 = 'v-L4-2';
  document.body.innerHTML = '<div id="root"></div>';
  window.location.hash = '#/settings';
  const container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => document.body.textContent?.includes('提示词') === true);
  await act(async () => {
    button('提示词').click();
    await Promise.resolve();
  });
  await waitFor(() => document.body.textContent?.includes('保存为新版本') === true);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('S2-UI-02 提示词管理', () => {
  it('L1–L7 七层可选，L4 显示当前版本与历史', async () => {
    const select = document.querySelector<HTMLSelectElement>('select#prompt-layer');
    expect(select).not.toBeNull();
    expect(select?.options.length).toBe(7);
    // 切到 L4
    await act(async () => {
      if (select !== null) {
        select.value = 'L4';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    await waitFor(() => document.body.textContent?.includes('L4 · 当前 v2（2 个版本）') === true);
    expect(document.querySelector('[data-testid="prompt-version-1"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="prompt-version-2"]')).not.toBeNull();
  });

  it('版本对比：勾选两版显示相似度与差异行', async () => {
    const select = document.querySelector<HTMLSelectElement>('select#prompt-layer');
    await act(async () => {
      if (select !== null) {
        select.value = 'L4';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="prompt-version-2"]') !== null);
    const check1 = document.querySelector<HTMLInputElement>('input[aria-label="选择 v1 对比"]');
    const check2 = document.querySelector<HTMLInputElement>('input[aria-label="选择 v2 对比"]');
    await act(async () => {
      check1?.click();
      check2?.click();
      await Promise.resolve();
    });
    await waitFor(() => document.body.textContent?.includes('版本对比 v1 ↔ v2') === true);
    expect(document.querySelector('ul[aria-label="版本差异行"]')?.textContent).toContain('L4 v2 内容');
  });

  it('回滚：调用 rollback 并刷新当前版本', async () => {
    const select = document.querySelector<HTMLSelectElement>('select#prompt-layer');
    await act(async () => {
      if (select !== null) {
        select.value = 'L4';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="prompt-version-1"]') !== null);
    const rollback = button('回滚到 v1');
    await act(async () => {
      rollback.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => requested.some((line) => line === 'POST /prompt-templates/t-L4/rollback'));
    await waitFor(() => document.body.textContent?.includes('L4 · 当前 v1') === true);
  });

  it('纯净拦截：内联错误 + 命中高亮，且不发出版本保存', async () => {
    const select = document.querySelector<HTMLSelectElement>('select#prompt-layer');
    await act(async () => {
      if (select !== null) {
        select.value = 'L4';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    const editor = document.querySelector<HTMLTextAreaElement>('textarea#prompt-content');
    expect(editor).not.toBeNull();
    if (editor !== null) await fill(editor, '过滤敏感内容后再写');
    await act(async () => {
      button('保存为新版本').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="purity-block"]') !== null);
    expect(document.querySelector('[data-testid="purity-block"]')?.textContent).toContain('已阻止保存');
    expect(document.querySelector('mark')?.textContent).toBe('过滤敏感内容');
    expect(requested.filter((line) => line === 'POST /prompt-templates/t-L4/versions').length).toBe(1);
  });

  it('A/B：生成并排结果并选用 A', async () => {
    await act(async () => {
      button('生成 A/B').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => document.querySelector('[data-testid="ab-body-a"]') !== null, 8000);
    expect(document.querySelector('[data-testid="ab-body-a"]')?.textContent).toBe('甲版本正文');
    expect(document.querySelector('[data-testid="ab-body-b"]')?.textContent).toBe('乙版本正文');
    await act(async () => {
      button('选用 A').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() =>
      requested.some((line) => line === 'POST /ab-tests/ab1/choose'),
    );
    await waitFor(() => document.body.textContent?.includes('已选用 A') === true);
  });
});
