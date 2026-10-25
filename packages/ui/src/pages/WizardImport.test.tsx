// @vitest-environment jsdom
/**
 * S1-UI-02：作品库归档/搜索、4 步新建向导、解析重试、导入页。
 * 用内存 fetch 替身覆盖 API-01/03 的成功与失败路径。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

interface MockWork {
  id: string;
  title: string;
  genre: string | null;
  status: string;
  targetLength: number | null;
  wordCountCached: number;
  chapterCountCached: number;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}
interface MockRef {
  id: string;
  title: string;
  format: string;
  sizeBytes: number;
  wordCount: number;
  chapterCount: number;
  status: 'pending' | 'parsing' | 'ready' | 'failed';
  errorCode: string | null;
  createdAt: string;
}
interface MockImport {
  id: string;
  workId: string;
  fileName: string;
  status: 'pending' | 'parsing' | 'ready' | 'failed';
  detectedChapters: number;
  wordCount: number;
  strategy: string | null;
  chapters: { no: number; title: string; charStart: number; charEnd: number; wordCount: number }[];
  errorCode: string | null;
  committedAt: string | null;
}

const now = new Date().toISOString();
let works: MockWork[] = [];
let refs: MockRef[] = [];
let importRecord: MockImport | null = null;
let failParseOnce = false;
let exfiltrationAck = true;
let settingsPatches: Record<string, unknown>[] = [];
let root: Root | null = null;
let container: HTMLElement;

function work(partial: Partial<MockWork> & { id: string; title: string }): MockWork {
  return {
    genre: '悬疑',
    status: 'writing',
    targetLength: 800_000,
    wordCountCached: 120_000,
    chapterCountCached: 12,
    rowVersion: 0,
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function failure(code: string, message: string, status = 400): Response {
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

  if (method === 'GET' && path === '/works') {
    const q = url.searchParams.get('q') ?? '';
    const includeArchived = url.searchParams.get('includeArchived') === 'true';
    const status = url.searchParams.get('status') ?? '';
    const items = works.filter((item) => {
      if (!includeArchived && status !== 'archived' && item.status === 'archived') return false;
      if (status !== '' && item.status !== status) return false;
      if (q !== '' && !item.title.includes(q)) return false;
      return true;
    });
    return json({ items, nextCursor: null });
  }
  if (method === 'POST' && path === '/works') {
    const created = work({
      id: 'w-new',
      title: String(body?.title ?? ''),
      genre: typeof body?.genre === 'string' ? body.genre : null,
      status: 'draft',
      targetLength: typeof body?.target_length === 'number' ? body.target_length : null,
      wordCountCached: 0,
      chapterCountCached: 0,
    });
    works = [...works, created];
    return json({ work: created, settings: {} }, 201);
  }
  if (method === 'PATCH' && path === '/works/w-new/settings') {
    settingsPatches.push(body ?? {});
    return json({ settings: { imitationStrength: body?.imitationStrength ?? 'medium' }, effectiveFrom: 'next_chapter' });
  }
  const archiveMatch = /^\/works\/([^/]+)\/(archive|restore)$/u.exec(path);
  if (method === 'POST' && archiveMatch !== null) {
    const target = works.find((item) => item.id === archiveMatch[1]);
    if (target === undefined) return failure('E_NOT_FOUND', '作品不存在', 404);
    target.status = archiveMatch[2] === 'archive' ? 'archived' : 'draft';
    return json(target);
  }
  const refsMatch = /^\/works\/([^/]+)\/refs$/u.exec(path);
  if (refsMatch !== null && method === 'POST') {
    const ref: MockRef = {
      id: 'r1',
      title: 'ref.txt',
      format: 'txt',
      sizeBytes: 10,
      wordCount: 5000,
      chapterCount: 2,
      status: 'parsing',
      errorCode: null,
      createdAt: now,
    };
    refs = [ref];
    return json({ refId: ref.id, status: 'pending' }, 201);
  }
  if (refsMatch !== null && method === 'GET') {
    return json({ items: refs, count: refs.length, limit: 10 });
  }
  const parseMatch = /^\/works\/([^/]+)\/refs\/([^/]+)\/parse$/u.exec(path);
  if (method === 'POST' && parseMatch !== null) {
    const ref = refs.find((item) => item.id === parseMatch[2]);
    if (ref === undefined) return failure('E_NOT_FOUND', '参考书不存在', 404);
    if (failParseOnce) {
      failParseOnce = false;
      ref.status = 'failed';
      ref.errorCode = 'E_REF_PARSE_FAILED';
    } else {
      ref.status = 'ready';
      ref.errorCode = null;
    }
    return json({ taskId: 't-ref' }, 202);
  }
  const archiveStart = /^\/works\/([^/]+)\/archives$/u.exec(path);
  if (method === 'POST' && archiveStart !== null) {
    if (!exfiltrationAck) {
      return failure('E_EXFIL_UNACKED', '尚未确认「原文将发送至模型服务商」', 409);
    }
    return json({ taskId: 't-archive' }, 202);
  }
  if (method === 'PUT' && path === '/settings') {
    if (typeof body?.exfiltrationAck === 'boolean') exfiltrationAck = body.exfiltrationAck;
    return json({ exfiltrationAck, 'backup.encrypt': false });
  }
  if (method === 'GET' && path === '/tasks/t-archive') {
    return json({
      task: { id: 't-archive', type: 'archive_extract', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null },
      steps: [],
    });
  }
  const latestArchive = /^\/works\/([^/]+)\/archives\/latest$/u.exec(path);
  if (method === 'GET' && latestArchive !== null) {
    return json({
      id: 'a1',
      workId: latestArchive[1],
      version: 1,
      sourceKind: 'reference',
      plotSummary: '档案员追查被篡改的记忆。',
      characters: [{ id: 'c1', name: '林晚', role: '主角', identity: '档案员' }],
      world: [{ id: 'w1', name: '记忆档案馆', rule: '记忆可存档' }],
    });
  }
  const clarify = /^\/works\/([^/]+)\/clarify$/u.exec(path);
  if (method === 'POST' && clarify !== null) {
    return json({ questions: ['核心冲突是什么？', '主角最怕失去什么？'] });
  }

  if (method === 'POST' && path === '/imports') {
    importRecord = {
      id: 'imp1',
      workId: 'w-import',
      fileName: 'old.txt',
      status: 'pending',
      detectedChapters: 0,
      wordCount: 0,
      strategy: null,
      chapters: [],
      errorCode: null,
      committedAt: null,
    };
    return json({ importId: 'imp1', workId: 'w-import', status: 'pending' }, 201);
  }
  if (method === 'POST' && path === '/imports/imp1/parse') {
    if (importRecord === null) return failure('E_NOT_FOUND', '导入不存在', 404);
    importRecord = {
      ...importRecord,
      status: 'ready',
      detectedChapters: 2,
      wordCount: 3000,
      strategy: 'heading',
      chapters: [
        { no: 1, title: '第一章 雨停', charStart: 0, charEnd: 1500, wordCount: 1500 },
        { no: 2, title: '第二章 匿名档案', charStart: 1500, charEnd: 3000, wordCount: 1500 },
      ],
    };
    return json({ importId: 'imp1', detectedChapters: 2, wordCount: 3000, strategy: 'heading' });
  }
  if (method === 'GET' && path === '/imports/imp1') {
    return importRecord === null ? failure('E_NOT_FOUND', '导入不存在', 404) : json(importRecord);
  }
  if (method === 'PATCH' && path === '/imports/imp1/chapters') {
    if (importRecord === null) return failure('E_NOT_FOUND', '导入不存在', 404);
    importRecord = {
      ...importRecord,
      strategy: 'manual',
      chapters: Array.isArray(body?.chapters) ? (body.chapters as MockImport['chapters']) : importRecord.chapters,
    };
    return json(importRecord);
  }
  if (method === 'POST' && path === '/imports/imp1/commit') {
    if (importRecord === null) return failure('E_NOT_FOUND', '导入不存在', 404);
    importRecord = { ...importRecord, committedAt: now };
    return json({
      importId: 'imp1',
      workId: 'w-import',
      chapterCount: 2,
      taskId: 't-check',
      consistency: { issues: 2, detected: 2, taskStatus: 'completed' },
    }, 201);
  }
  if (method === 'GET' && path === '/works/w-import/consistency-issues') {
    return json({
      items: [
        { id: 'i1', chapterId: 'c1', dimension: 'char', severity: 'warn', quote: '林晚的头发是银白色。', evidence: {} },
        { id: 'i2', chapterId: 'c2', dimension: 'timeline', severity: 'warn', quote: '林晚今年三十一岁。', evidence: {} },
      ],
    });
  }
  return failure('E_NOT_FOUND', `未覆盖的 mock 路由：${method} ${path}`, 404);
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

function buttonByText(text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) =>
    (item.textContent ?? '').includes(text),
  );
  if (button === undefined) throw new Error(`找不到按钮：${text}`);
  return button;
}

function buttonByExactText(text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => (item.textContent ?? '').trim() === text,
  );
  if (button === undefined) throw new Error(`找不到按钮（精确）：${text}`);
  return button;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
}

async function fill(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value',
  )?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

async function fillSelect(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  await act(async () => {
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
}

async function chooseFile(input: HTMLInputElement, file: File): Promise<void> {
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function renderAt(hash: string): Promise<void> {
  await act(async () => {
    window.location.hash = hash;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderApp(hash: string): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await renderAt(hash);
}

beforeEach(() => {
  settingsPatches = [];
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  works = [
    work({ id: 'w1', title: '连载作品' }),
    work({ id: 'w2', title: '归档作品', status: 'archived', wordCountCached: 200_000 }),
  ];
  refs = [];
  importRecord = null;
  failParseOnce = false;
  exfiltrationAck = true;
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('S1-UI-02 作品库 / 向导 / 导入页', () => {
  it('作品库：归档默认隐藏，显示后可搜索并恢复', async () => {
    await renderApp('#/works');
    await waitFor(() => document.body.textContent?.includes('连载作品') === true);
    const bookTitles = (): string[] =>
      [...document.querySelectorAll('.book-title')].map((item) => item.textContent ?? '');
    expect(bookTitles()).not.toContain('归档作品');

    await click(buttonByText('显示归档'));
    await waitFor(() => bookTitles().includes('归档作品'));
    await click(buttonByText('恢复'));
    await waitFor(() => fetchMock.mock.calls.some((call) => String(call[0]).includes('/archive') || String(call[0]).includes('/restore')));

    await fill(document.querySelector<HTMLInputElement>('#work-search') as HTMLInputElement, '连载');
    await flush(350);
    await waitFor(() => document.body.textContent?.includes('连载作品') === true);
    expect(bookTitles()).not.toContain('归档作品');
  });

  it('4 步向导：每步校验 → 参考书解析 → 档案 → 澄清 → 完成', async () => {
    await renderApp('#/works/new');
    await click(buttonByText('下一步'));
    expect(document.body.textContent).toContain('请填写作品标题');
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/works') && call[1]?.method === 'POST')).toBe(false);

    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '新书测试');
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('2. 上传参考书') === true);

    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="ref-file-input"]') as HTMLInputElement;
    await chooseFile(fileInput, new File(['第一章\n正文'], 'ref.txt', { type: 'text/plain' }));
    await waitFor(() => document.body.textContent?.includes('解析完成') === true, 5000);
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('档案 v1') === true, 5000);
    expect(document.body.textContent).toContain('林晚');
    await click(buttonByText('下一步'));

    await fill(document.querySelector<HTMLTextAreaElement>('#wizard-message') as HTMLTextAreaElement, '写一个档案员追查记忆的故事');
    await click(buttonByText('发送澄清'));
    await waitFor(() => document.body.textContent?.includes('核心冲突是什么？') === true);
    await click(buttonByExactText('完成'));
    expect(window.location.hash).toBe('#/works');
    await waitFor(() => document.body.textContent?.includes('作品已创建') === true);
  });

  it('S3-UI-03 选题材模板：预填题材/篇幅/L5 版本，第 4 步澄清文本已填好', async () => {
    await renderApp('#/works/new');
    await fillSelect(document.querySelector<HTMLSelectElement>('#wizard-template') as HTMLSelectElement, 'scifi');
    await waitFor(() => document.body.textContent?.includes('L5 负面清单 强化版') === true);
    expect((document.querySelector<HTMLSelectElement>('#wizard-genre') as HTMLSelectElement).value).toBe('科幻');
    expect((document.querySelector<HTMLInputElement>('#wizard-length') as HTMLInputElement).value).toBe('600000');
    expect(document.body.textContent).toContain('雷区：技术设定不越界成魔法');

    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '科幻模板作品');
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('2. 上传参考书') === true);
    // 模板决定的 L5 档写进作品设置（生成时按强度取对应负面清单版本）。
    expect(settingsPatches).toEqual([{ imitationStrength: 'heavy' }]);

    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="ref-file-input"]') as HTMLInputElement;
    await chooseFile(fileInput, new File(['第一章正文'], 'scifi.txt', { type: 'text/plain' }));
    await waitFor(() => document.body.textContent?.includes('解析完成') === true, 5000);
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('档案 v1') === true, 5000);
    await click(buttonByText('下一步'));

    const message = document.querySelector<HTMLTextAreaElement>('#wizard-message') as HTMLTextAreaElement;
    expect(message.value).toContain('题材：科幻');
    expect(message.value).toContain('视角：第三人称全知');
    expect(message.value).toContain('目标篇幅：600000 字');
  });

  it('S3-UI-03 跳过模板：不强制，也不写仿写强度', async () => {
    await renderApp('#/works/new');
    const select = document.querySelector<HTMLSelectElement>('#wizard-template') as HTMLSelectElement;
    await fillSelect(select, 'mystery');
    await click(buttonByText('跳过模板'));
    await waitFor(() => document.body.textContent?.includes('已跳过模板') === true);

    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '无模板作品');
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('2. 上传参考书') === true);
    expect(settingsPatches).toEqual([]);
  });

  it('出域未确认：向导要求勾选确认后再抽取档案', async () => {
    exfiltrationAck = false;
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '出域确认测试');
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('2. 上传参考书') === true);
    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="ref-file-input"]') as HTMLInputElement;
    await chooseFile(fileInput, new File(['第一章\n正文'], 'ack.txt', { type: 'text/plain' }));
    await waitFor(() => document.body.textContent?.includes('解析完成') === true, 5000);
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('尚未确认') === true);

    const checkbox = document.querySelector<HTMLInputElement>('#wizard-exfil-ack') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    await click(checkbox);
    await click(buttonByText('确认并继续抽取'));
    await waitFor(() => document.body.textContent?.includes('档案 v1') === true, 5000);
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/settings') && call[1]?.method === 'PUT')).toBe(true);
  });

  it('参考书解析失败可重试', async () => {
    failParseOnce = true;
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '重试测试');
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('2. 上传参考书') === true);
    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="ref-file-input"]') as HTMLInputElement;
    await chooseFile(fileInput, new File(['第一章\n正文'], 'retry.txt', { type: 'text/plain' }));
    await waitFor(() => document.body.textContent?.includes('解析失败') === true);
    await click(buttonByText('重试'));
    await waitFor(() => document.body.textContent?.includes('解析完成') === true, 5000);
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/parse')).length).toBeGreaterThanOrEqual(2);
  });

  it('导入页：上传 → 解析 → 调章 → 提交体检', async () => {
    await renderApp('#/import');
    await click(buttonByText('上传并解析'));
    expect(document.body.textContent).toContain('请先选择旧稿文件');

    const input = document.querySelector<HTMLInputElement>('[data-testid="import-file-input"]') as HTMLInputElement;
    await chooseFile(input, new File(['旧稿内容'], 'old.txt', { type: 'text/plain' }));
    await click(buttonByText('上传并解析'));
    await waitFor(() => document.body.textContent?.includes('2. 章节确认') === true);

    const chapterInput = document.querySelector<HTMLInputElement>('#import-chapter-1') as HTMLInputElement;
    expect(chapterInput).not.toBeNull();
    await fill(chapterInput, '改过的第一章');
    await click(buttonByText('保存章节'));
    await click(buttonByText('提交建档'));
    await waitFor(() => document.body.textContent?.includes('已建档') === true);
    expect(document.body.textContent).toContain('2 处问题');
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('/consistency-issues'))).toBe(true);
  });
});
