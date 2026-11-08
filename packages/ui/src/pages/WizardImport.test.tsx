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
import { saveWizardDraft } from '../lib/wizard-draft';

interface MockWork {
  id: string;
  title: string;
  genre: string | null;
  status: string;
  targetLength: number | null;
  wordCount: number;
  chapterCount: number;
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
let pool: MockPoolRef[] = [];
let outlineAdopted = false;
let outlineRequest: Record<string, unknown> | null = null;
let archiveRunningPolls = 0;
let archiveStatus: 'running' | 'completed' | 'canceled' = 'completed';
let archiveCancelCalls = 0;
let importRecord: MockImport | null = null;
let failParseOnce = false;
let exfiltrationAck = true;
let settingsPatches: Record<string, unknown>[] = [];
/** 参考书推荐（书籍画像推荐层）的替身状态。 */
let recommendResult: Record<string, unknown> | null = null;
let recommendCalls: { query?: string; genre?: string }[] = [];
let profileStatusResult: Record<string, unknown> | null = null;
let root: Root | null = null;
let container: HTMLElement;

interface MockPoolRef {
  id: string;
  title: string;
  format: string;
  sizeBytes: number;
  wordCount: number;
  chapterCount: number;
  excludedChapters: number;
  status: 'pending' | 'parsing' | 'ready' | 'failed';
  errorCode: string | null;
  createdAt: string;
  attached: boolean;
  workCount: number;
  participate: boolean;
}

const candidateBatch = {
  id: 'ob1',
  workId: 'w-new',
  level: 'L0',
  kind: 'generate',
  parentOutlineId: null,
  baseOutlineId: null,
  prompt: '写一个档案员追查记忆的故事',
  source: {},
  status: 'proposed',
  selectedOrdinal: null,
  outlineId: null,
  createdAt: now,
  updatedAt: now,
  candidates: [
    { ordinal: 1, angle: '线索推演', angleDirective: '以档案为线', payload: { genre: '悬疑', theme: '记忆被篡改' }, chapters: [] },
    { ordinal: 2, angle: '双主角', angleDirective: '对照叙事', payload: { genre: '悬疑', theme: '两份档案' }, chapters: [] },
  ],
};

const outlineView = {
  id: 'o1',
  workId: 'w-new',
  level: 'L0',
  version: 1,
  status: 'draft',
  parentId: null,
  payload: { genre: '悬疑', theme: '记忆被篡改' },
  confirmedAt: null,
  invalidatedReason: null,
};

function work(partial: Partial<MockWork> & { id: string; title: string }): MockWork {
  return {
    genre: '悬疑',
    status: 'writing',
    targetLength: 800_000,
    wordCount: 120_000,
    chapterCount: 12,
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
      wordCount: 0,
      chapterCount: 0,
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
  const deleteMatch = /^\/works\/([^/]+)$/u.exec(path);
  if (method === 'DELETE' && deleteMatch !== null) {
    if (body?.confirm !== '删除') return failure('E_VALIDATION', '删除作品需要 body.confirm = "删除"', 400);
    const target = works.find((item) => item.id === deleteMatch[1]);
    if (target === undefined) return failure('E_NOT_FOUND', '作品不存在', 404);
    if (body?.row_version !== target.rowVersion) return failure('E_STATE_CONFLICT', 'row_version 冲突', 409);
    works = works.filter((item) => item.id !== target.id);
    return json({ deleted: true });
  }
  if (method === 'GET' && path === '/works/w-new') {
    return json(work({ id: 'w-new', title: '续写作品' }));
  }
  if (method === 'GET' && path === '/works/w-new/sequel') {
    // 续写面板会跟着向导一起挂上来：没有落地正文的空作品返回全零进度
    return json({
      originKind: 'new',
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
    return json({
      items: refs.map((item) => ({ ...item, participate: item.status === 'ready', excludedChapters: 0 })),
      count: refs.length,
      limit: 10,
      participating: refs.filter((item) => item.status === 'ready').length,
      refCount: 3,
    });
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
    if (archiveStatus === 'canceled') {
      return json({
        task: { id: 't-archive', type: 'archive_extract', status: 'canceled', doneUnits: 2, totalUnits: 200, currentUnit: null, errorCode: null, errorMessageJson: null },
        steps: [],
      });
    }
    if (archiveStatus === 'running' || archiveRunningPolls > 0) {
      if (archiveRunningPolls > 0) archiveRunningPolls -= 1;
      return json({
        task: { id: 't-archive', type: 'archive_extract', status: 'running', doneUnits: 3, totalUnits: 200, currentUnit: 'ch4', errorCode: null, errorMessageJson: null },
        steps: [],
      });
    }
    return json({
      task: { id: 't-archive', type: 'archive_extract', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null },
      steps: [],
    });
  }
  if (method === 'POST' && path === '/tasks/t-archive/cancel') {
    archiveCancelCalls += 1;
    archiveStatus = 'canceled';
    return json({ id: 't-archive', status: 'canceled' });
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

  // 参考书推荐（新建向导第 2 步，0052 书籍画像推荐层）
  if (method === 'POST' && /^\/works\/[^/]+\/refs\/recommend$/u.test(path)) {
    const call: { query?: string; genre?: string } = {};
    if (typeof body?.query === 'string') call.query = body.query;
    if (typeof body?.genre === 'string') call.genre = body.genre;
    recommendCalls.push(call);
    if (recommendResult === null) return failure('E_NOT_FOUND', 'recommendResult 未设置', 500);
    return json(recommendResult);
  }
  if (method === 'GET' && path === '/refs/profile-status') {
    return json(
      profileStatusResult ?? {
        totalRefs: 2,
        readyRefs: 2,
        profiledRefs: 2,
        missingRefs: 0,
        parsingRefs: 0,
        embeddingReady: true,
      },
    );
  }

  // 素材池：全库共享的书（向导第 2 步挂载用）
  if (method === 'GET' && /^\/works\/[^/]+\/ref-library$/u.test(path)) {
    const q = url.searchParams.get('q') ?? '';
    const items = pool.filter((item) => q === '' || item.title.includes(q));
    return json({
      items,
      total: items.length,
      attached: refs.length,
      limit: 10,
      refCount: 3,
      participating: refs.filter((item) => item.status === 'ready').length,
    });
  }
  if (method === 'POST' && /^\/works\/[^/]+\/refs\/attach$/u.test(path)) {
    const book = pool.find((item) => item.id === String(body?.ref_id));
    if (book === undefined) return failure('E_NOT_FOUND', '参考书不存在', 404);
    book.attached = true;
    book.workCount += 1;
    if (!refs.some((item) => item.id === book.id)) {
      refs = [
        ...refs,
        {
          id: book.id,
          title: book.title,
          format: book.format,
          sizeBytes: book.sizeBytes,
          wordCount: book.wordCount,
          chapterCount: book.chapterCount,
          status: 'ready',
          errorCode: null,
          createdAt: now,
        },
      ];
    }
    return json({ refId: book.id, attached: true, alreadyAttached: false, participate: true }, 201);
  }

  // 大纲候选（向导第 5 步）
  if (method === 'GET' && /^\/works\/[^/]+\/outlines$/u.test(path)) {
    return json({ items: outlineAdopted ? [outlineView] : [] });
  }
  if (method === 'POST' && /^\/works\/[^/]+\/outline-candidates$/u.test(path)) {
    outlineRequest = body ?? {};
    return json({ batchId: 'ob1', taskId: 't-outline' }, 202);
  }
  if (method === 'GET' && path === '/tasks/t-outline') {
    return json({
      task: { id: 't-outline', type: 'outline_candidates', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null },
      steps: [],
    });
  }
  if (method === 'GET' && /^\/works\/[^/]+\/outline-candidates$/u.test(path)) {
    return json({ batch: outlineAdopted ? { ...candidateBatch, status: 'selected', selectedOrdinal: 1, outlineId: 'o1' } : candidateBatch });
  }
  if (method === 'POST' && /^\/outline-candidate-batches\/ob1\/select$/u.test(path)) {
    outlineAdopted = true;
    return json({ batch: { ...candidateBatch, status: 'selected', selectedOrdinal: body?.ordinal, outlineId: 'o1' }, outline: outlineView });
  }
  if (method === 'GET' && path === '/outlines/o1') {
    return json({ ...outlineView, chapters: [] });
  }
  if (method === 'GET' && /^\/outlines\/o1\/refinements$/u.test(path)) {
    return json({ batch: null });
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
  if (method === 'GET' && path === '/refs') {
    // 全库素材池（不带作品上下文）：向导第 1 步选续写源书走的就是这条。
    const q = url.searchParams.get('q') ?? '';
    const items = pool
      .filter((item) => (q === '' ? true : item.title.includes(q)))
      .map((item) => ({
        id: item.id,
        title: item.title,
        format: item.format,
        sizeBytes: item.sizeBytes,
        wordCount: item.wordCount,
        chapterCount: item.chapterCount,
        excludedChapters: item.excludedChapters,
        status: item.status,
        errorCode: item.errorCode,
        createdAt: now,
        workCount: item.workCount,
        vectorChunks: item.status === 'ready' ? 40 : 0,
        workIds: [] as string[],
        fileName: `${item.title}-mock`,
        filePath: `./data/refs/${item.id}`,
      }));
    return json({ items, total: items.length, limit: Number(url.searchParams.get('limit') ?? '30') });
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

/** jsdom 里只有 `.click()` 会走勾选的激活行为；dispatchEvent 派发 MouseEvent 不改 `checked`。 */
async function chooseRadio(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.click();
    await Promise.resolve();
  });
  await flush();
}

function modeInput(kind: 'new' | 'sequel' | 'imitation'): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(`[data-testid="wizard-mode-${kind}"] input`) as HTMLInputElement;
}

function titleModeInput(kind: 'origin' | 'originSuffix' | 'custom'): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(`[data-testid="sequel-title-${kind}"] input`) as HTMLInputElement;
}

function sourceInput(refId: string): HTMLInputElement {
  const row = document.querySelector<HTMLElement>(`[data-testid="sequel-source-${refId}"]`);
  return (row?.querySelector('input') ?? null) as HTMLInputElement;
}

/** 取第一条匹配请求的请求体（断言「发出去的到底是什么」，不看界面文案）。 */
function bodyOfCall(
  match: (input: string | URL | Request, init?: RequestInit) => boolean,
): Record<string, unknown> | undefined {
  const call = fetchMock.mock.calls.find((item) => match(item[0], item[1]));
  const body = call?.[1]?.body;
  return typeof body === 'string' ? (JSON.parse(body) as Record<string, unknown>) : undefined;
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

async function waitForPanel(title: string): Promise<void> {
  // 只认面板标题：顶部步骤条里也写着「2. 参考书」，用正文匹配会假通过。
  await waitFor(
    () => [...document.querySelectorAll('.ui-panel__title')].some((item) => (item.textContent ?? '').includes(title)),
  );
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
  // 向导草稿只活在本次标签页：不清掉会把上一条用例的半成品带进下一条
  window.sessionStorage.clear();
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  works = [
    work({ id: 'w1', title: '连载作品' }),
    work({ id: 'w2', title: '归档作品', status: 'archived', wordCount: 200_000 }),
  ];
  refs = [];
  pool = [
    {
      id: 'p1',
      title: '御兽契约录',
      format: 'txt',
      sizeBytes: 100,
      wordCount: 1_223_846,
      chapterCount: 640,
      excludedChapters: 2,
      status: 'ready',
      errorCode: null,
      createdAt: now,
      attached: false,
      workCount: 1,
      participate: true,
    },
    {
      id: 'p2',
      title: '坠落女王',
      format: 'epub',
      sizeBytes: 200,
      wordCount: 800_000,
      chapterCount: 300,
      excludedChapters: 0,
      status: 'parsing',
      errorCode: null,
      createdAt: now,
      attached: false,
      workCount: 0,
      participate: false,
    },
  ];
  outlineAdopted = false;
  outlineRequest = null;
  archiveRunningPolls = 0;
  archiveStatus = 'completed';
  archiveCancelCalls = 0;
  importRecord = null;
  failParseOnce = false;
  exfiltrationAck = true;
  recommendCalls = [];
  profileStatusResult = null;
  // 缺省给一个「无推荐结果」的良性响应：没写想法的面板只有手动入口，不打乱既有用例
  recommendResult = {
    items: [],
    remainingSlots: 10,
    limit: 10,
    profiled: 0,
    profileable: 0,
    profiling: 0,
    degraded: false,
    reason: null,
  };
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

  it('作品库：删除需确认，确认后从列表移除并清掉当前作品引用', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    localStorage.setItem('novel:lastWorkId', 'w1');
    await renderApp('#/works');
    await waitFor(() => document.body.textContent?.includes('连载作品') === true);
    const deleteButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (item) => item.textContent?.trim() === '删除',
    );
    if (deleteButton === undefined) throw new Error('找不到删除按钮');
    await click(deleteButton);
    await waitFor(() => fetchMock.mock.calls.some((call) => call[1]?.method === 'DELETE'));
    await waitFor(
      () => ![...document.querySelectorAll('.book-title')].some((item) => item.textContent === '连载作品'),
    );
    expect(confirm).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === 'DELETE')).toBe(true);
    expect(localStorage.getItem('novel:lastWorkId')).toBeNull();
    confirm.mockRestore();
  });

  it('5 步向导：每步校验 → 参考书解析 → 档案 → 澄清 → 生成大纲并采用 → 完成', async () => {
    await renderApp('#/works/new');
    await click(buttonByText('下一步'));
    expect(document.body.textContent).toContain('请填写作品标题');
    expect(fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/works') && call[1]?.method === 'POST')).toBe(false);

    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '新书测试');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');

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
    await click(buttonByText('下一步'));
    await waitForPanel('5. 生成大纲');

    // 第 4 步的需求文本直接灌进候选面板的提示词，第 2 步挂好的书自动带上
    const prompt = document.querySelector<HTMLTextAreaElement>('#outline-candidate-prompt') as HTMLTextAreaElement;
    expect(prompt.value).toBe('写一个档案员追查记忆的故事');
    await click(document.querySelector<HTMLButtonElement>('[data-testid="outline-candidate-generate"]') as HTMLButtonElement);
    await waitFor(() => document.body.textContent?.includes('已生成 2 份候选') === true, 5000);
    expect(outlineRequest).toMatchObject({
      level: 'L0',
      count: 3,
      prompt: '写一个档案员追查记忆的故事',
      refIds: ['r1'],
    });

    await click(document.querySelector<HTMLButtonElement>('[data-testid="outline-candidate-adopt-1"]') as HTMLButtonElement);
    await waitFor(() => document.body.textContent?.includes('已采用候选') === true, 5000);
    // 采用后大纲页的对话式修订面板出现（改哪里、怎么改都在那里说）
    await waitFor(() => document.body.textContent?.includes('AI 修改、细化与展开') === true, 5000);
    await click(buttonByExactText('完成'));
    // 完成后直达大纲页（下一步几乎总是确认 L2），不再落回作品库多一跳
    expect(window.location.hash).toBe('#/works/w-new/outline');
    await waitFor(() => document.body.textContent?.includes('作品已创建') === true);
  });

  it('B0-3：第 2 步回退第 1 步再「下一步」，不重复创建作品（POST /works 只发一次）', async () => {
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '防重测试');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await click(buttonByText('上一步'));
    await waitFor(() => document.body.textContent?.includes('1. 基本信息') === true);
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    const createCalls = fetchMock.mock.calls.filter(
      (call) => String(call[0]).endsWith('/works') && call[1]?.method === 'POST',
    );
    expect(createCalls).toHaveLength(1);
    expect(works.filter((work) => work.id === 'w-new')).toHaveLength(1);
  });

  it('向导第 2 步列出素材池并把已有的书挂到本作品（存量参考书不再显示为「无」）', async () => {
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '素材池作品');
    await click(buttonByText('下一步'));
    await waitFor(() => document.body.textContent?.includes('全库已有 2 本') === true);
    expect(document.querySelector('[data-testid="pool-item-p1"]')).not.toBeNull();
    expect(document.body.textContent).toContain('御兽契约录');
    expect(document.body.textContent).toContain('本作品还没有参考书');

    const mountButton = document.querySelector<HTMLButtonElement>(
      '[data-testid="pool-attach-p1"]',
    ) as HTMLButtonElement;
    expect(mountButton.disabled).toBe(false);
    await click(mountButton);
    await waitFor(
      () => fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/refs/attach') && call[1]?.method === 'POST') === true,
    );
    // 挂上来的书进本作品参考书列表，未解析完的书不能挂
    await waitFor(
      () => (document.querySelector('[data-testid="pool-item-p1"]')?.textContent ?? '').includes('已在本作品'),
    );
    expect(document.querySelector('[data-testid="pool-item-p1"]')?.textContent).toContain('已在本作品');
    const pending = document.querySelector<HTMLButtonElement>('[data-testid="pool-attach-p2"]') as HTMLButtonElement;
    expect(pending.disabled).toBe(true);
    await click(buttonByText('下一步'));
    await waitForPanel('3. 档案（可选增强）');
  });

  it('续写模式：第 1 步选源书就定了书名（默认沿用原名），且不把源书挂成参考书', async () => {
    await renderApp('#/works/new');
    await chooseRadio(modeInput('sequel'));
    // 一进续写模式就把已解析完成的书摆出来：让作者先点一次「搜索」才知道有书可选，是隐藏步骤
    await waitFor(() => document.querySelector('[data-testid="sequel-source-list"]') !== null);
    expect(document.body.textContent).toContain('御兽契约录');
    // p2 还在解析：落地不出章，不给选
    expect(document.querySelector('[data-testid="sequel-source-p2"]')).toBeNull();

    await chooseRadio(sourceInput('p1'));
    expect(document.querySelector('[data-testid="sequel-title-preview"]')?.textContent).toContain('书名将为《御兽契约录》');

    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    const created = bodyOfCall((input, init) => /\/works$/u.test(String(input)) && init?.method === 'POST');
    expect(created?.title).toBe('御兽契约录');
    // PRD FR-12 规则 7：源书只当正文来源。挂成参考书会白占 10 本名额，还让同一本书既当前文又当范本
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/refs/attach') && call[1]?.method === 'POST'),
    ).toBe(false);
  });

  it('续写模式：切「原名 + 续写」带后缀，切「自己起」才要作者填名', async () => {
    await renderApp('#/works/new');
    await chooseRadio(modeInput('sequel'));
    await waitFor(() => document.querySelector('[data-testid="sequel-source-list"]') !== null);
    await chooseRadio(sourceInput('p1'));

    await chooseRadio(titleModeInput('originSuffix'));
    expect(document.querySelector('[data-testid="sequel-title-preview"]')?.textContent).toContain('书名将为《御兽契约录 · 续写》');

    await chooseRadio(titleModeInput('custom'));
    const box = document.querySelector<HTMLInputElement>('[data-testid="sequel-title-input"]') as HTMLInputElement;
    // 换成自己起时把已经认得出的原名留在框里，作者改字比重新打字省事
    expect(box.value).toBe('御兽契约录');
    await fill(box, '第二部·归墟');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    expect(bodyOfCall((input, init) => /\/works$/u.test(String(input)) && init?.method === 'POST')?.title).toBe('第二部·归墟');
  });

  it('续写模式：没选源书又要沿用原名时不建作品，把缺什么说清楚', async () => {
    await renderApp('#/works/new');
    await chooseRadio(modeInput('sequel'));
    await waitFor(() => document.querySelector('[data-testid="sequel-source-list"]') !== null);
    await click(buttonByText('下一步'));
    expect(document.body.textContent).toContain('还没选要续写的那本书');
    expect(
      fetchMock.mock.calls.some((call) => /\/works$/u.test(String(call[0])) && call[1]?.method === 'POST'),
    ).toBe(false);
  });

  it('续写模式：第 3 步抽的是自有档案（source=own），不是参考书档案', async () => {
    await renderApp('#/works/new');
    await chooseRadio(modeInput('sequel'));
    await waitFor(() => document.querySelector('[data-testid="sequel-source-list"]') !== null);
    await chooseRadio(sourceInput('p1'));
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    // 续写不必挂参考书也能往下走：第 1 步挑中的源书就是正文来源
    await click(buttonByText('下一步'));
    await waitForPanel('3. 档案（可选增强）');
    expect(document.body.textContent).toContain('续写作品要抽的是');
    await waitFor(
      () => fetchMock.mock.calls.some((call) => /\/archives$/u.test(String(call[0])) && call[1]?.method === 'POST'),
      5000,
    );
    const body = bodyOfCall((input, init) => /\/archives$/u.test(String(input)) && init?.method === 'POST');
    expect(body?.source).toBe('own');
  });

  it('刷新回来接着走：草稿里有作品 id 就直接回到第 2 步，不会建出第二本', async () => {
    saveWizardDraft({
      workId: 'w-new',
      mode: 'sequel',
      source: { refId: 'p1', title: '御兽契约录', chapterCount: 640, wordCount: 1_223_846 },
      sequelTitleMode: 'origin',
      title: '御兽契约录',
      genre: '',
      targetLength: '',
      message: '',
      recommendEnabled: true,
    });
    await renderApp('#/works/new');
    await waitForPanel('2. 参考书');
    expect(
      fetchMock.mock.calls.some((call) => /\/works$/u.test(String(call[0])) && call[1]?.method === 'POST'),
    ).toBe(false);
  });

  it('作品库「续写一本」把人送进续写模式的新建向导', async () => {
    await renderApp('#/works');
    await click(document.querySelector<HTMLElement>('[data-testid="library-sequel"]') as HTMLElement);
    await waitFor(() => window.location.hash === '#/works/new');
    await waitFor(
      () => document.querySelector<HTMLInputElement>('[data-testid="wizard-mode-sequel"] input')?.checked === true,
    );
  });

  it('跳过模板在未选模板时也可点，且类型框能吃模板外的题材', async () => {
    await renderApp('#/works/new');
    const skip = buttonByText('跳过模板');
    expect(skip.disabled).toBe(false);
    await click(skip);
    await waitFor(() => document.body.textContent?.includes('已跳过模板') === true);

    const templateSelect = document.querySelector<HTMLSelectElement>('#wizard-template') as HTMLSelectElement;
    expect(templateSelect.options.length).toBeGreaterThan(8);
    const genre = document.querySelector<HTMLInputElement>('#wizard-genre') as HTMLInputElement;
    expect(genre.getAttribute('list')).toBe('wizard-genre-list');
    expect(document.querySelectorAll('#wizard-genre-list option').length).toBeGreaterThan(8);
    await fill(genre, '志怪');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '自定义题材');
    await click(buttonByText('下一步'));
    await waitFor(
      () => fetchMock.mock.calls.some((call) => call[1]?.method === 'POST' && String(call[1]?.body ?? '').includes('志怪')) === true,
    );
  });

  it('跳过澄清：不在第 4 步卡住，第 5 步仍能生成大纲', async () => {
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '跳过澄清');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await click(buttonByText('跳过参考书'));
    await waitForPanel('3. 档案（可选增强）');
    await waitFor(() => document.body.textContent?.includes('档案 v1') === true, 5000);
    await click(buttonByText('下一步'));
    await waitForPanel('4. 需求澄清');
    await click(buttonByText('下一步'));
    expect(document.body.textContent).toContain('先写一句创作需求');

    await fill(document.querySelector<HTMLTextAreaElement>('#wizard-message') as HTMLTextAreaElement, '要写慢热但每章有钩子');
    await click(document.querySelector<HTMLButtonElement>('[data-testid="skip-clarify"]') as HTMLButtonElement);
    await waitForPanel('5. 生成大纲');
    await click(buttonByExactText('完成'));
    expect(window.location.hash).toBe('#/works/w-new/outline');
  });

  it('S3-UI-03 选题材模板：预填题材/篇幅/L5 版本，第 4 步澄清文本已填好', async () => {
    await renderApp('#/works/new');
    await fillSelect(document.querySelector<HTMLSelectElement>('#wizard-template') as HTMLSelectElement, 'scifi');
    await waitFor(() => document.body.textContent?.includes('L5 负面清单 强化版') === true);
    expect((document.querySelector<HTMLInputElement>('#wizard-genre') as HTMLInputElement).value).toBe('科幻');
    expect((document.querySelector<HTMLInputElement>('#wizard-length') as HTMLInputElement).value).toBe('600000');
    expect(document.body.textContent).toContain('雷区：技术设定不越界成魔法');

    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '科幻模板作品');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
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
    await waitForPanel('2. 参考书');
    expect(settingsPatches).toEqual([]);
  });

  it('出域未确认：向导要求勾选确认后再抽取档案', async () => {
    exfiltrationAck = false;
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '出域确认测试');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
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

  it('参考书默认走抽样快速建档（mode=quick）：分钟级出草案，不再一上来就逐章精抽', async () => {
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '抽样建档');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await click(buttonByText('跳过参考书'));
    await waitForPanel('3. 档案（可选增强）');
    await waitFor(
      () => fetchMock.mock.calls.some((call) => /\/archives$/u.test(String(call[0])) && call[1]?.method === 'POST'),
      5000,
    );
    const body = bodyOfCall((input, init) => /\/archives$/u.test(String(input)) && init?.method === 'POST');
    expect(body?.mode).toBe('quick');
  });

  it('参考书解析失败可重试', async () => {
    failParseOnce = true;
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '重试测试');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    const fileInput = document.querySelector<HTMLInputElement>('[data-testid="ref-file-input"]') as HTMLInputElement;
    await chooseFile(fileInput, new File(['第一章\n正文'], 'retry.txt', { type: 'text/plain' }));
    await waitFor(() => document.body.textContent?.includes('解析失败') === true);
    await click(buttonByText('重试'));
    await waitFor(() => document.body.textContent?.includes('解析完成') === true, 5000);
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/parse')).length).toBeGreaterThanOrEqual(2);
  });

  it('档案还在后台跑时不谎报失败：给进度，跑完才出档案', async () => {
    // 本机主笔跑几百章的书是分钟级的：以前 30 秒就判失败，而服务端任务还在 running
    archiveRunningPolls = 1;
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '档案慢一点');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await click(buttonByText('跳过参考书'));
    await waitForPanel('3. 档案（可选增强）');
    await waitFor(
      () => (document.querySelector('[data-testid="archive-progress"]')?.textContent ?? '').includes('3/200 批 · 正在 ch4'),
      6000,
    );
    expect(document.body.textContent).not.toContain('档案抽取失败');
    // 第二轮轮询（1.5s 一次）拿到 completed 才出档案
    await waitFor(() => document.body.textContent?.includes('档案 v1') === true, 9000);
    expect(document.querySelector('[data-testid="archive-progress"]')).toBeNull();
  }, 25_000);

  it('可以不等：取消抽取后不再花钱，直接跳过进下一步', async () => {
    archiveStatus = 'running';
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '不想等抽取');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await click(buttonByText('跳过参考书'));
    await waitForPanel('3. 档案（可选增强）');
    await waitFor(() => document.querySelector('[data-testid="archive-progress"]') !== null);
    // 跑着的时候「下一步」不给点：要么等，要么先跳过
    expect([...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').trim() === '下一步')?.disabled).toBe(true);

    await click(document.querySelector<HTMLButtonElement>('[data-testid="archive-cancel"]') as HTMLButtonElement);
    await waitFor(() => archiveCancelCalls === 1);
    await waitFor(() => document.querySelector('[data-testid="archive-canceled"]') !== null);
    expect(document.body.textContent).not.toContain('档案抽取失败');
    expect(document.body.textContent).toContain('不会再产生模型调用费');

    await click(document.querySelector<HTMLButtonElement>('[data-testid="archive-skip"]') as HTMLButtonElement);
    await waitForPanel('4. 需求澄清');
  }, 20_000);

  it('参考书推荐：第 1 步写想法，第 2 步自动推荐并勾选挂载', async () => {
    recommendResult = {
      items: [
        { id: 'p1', title: '御兽契约录', format: 'txt', wordCount: 1_223_846, chapterCount: 640, workCount: 1, tier: 'primary' },
        { id: 'p3', title: '末世囤货指南', format: 'epub', wordCount: 900_000, chapterCount: 420, workCount: 0, tier: 'related' },
      ],
      remainingSlots: 10,
      limit: 10,
      profiled: 2,
      profileable: 0,
      profiling: 0,
      degraded: false,
      reason: null,
    };
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '推荐作品');
    await fill(
      document.querySelector<HTMLTextAreaElement>('#wizard-idea') as HTMLTextAreaElement,
      '末世里靠囤货活下去',
    );
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await waitFor(() => recommendCalls.length === 1);
    expect(recommendCalls[0]?.query).toBe('末世里靠囤货活下去');
    // 档位是排名不是百分比：只给「优先看」这类相对档
    await waitFor(() => document.querySelector('[data-testid="ref-recommend-list"]') !== null);
    expect(document.body.textContent).toContain('优先看');
    expect(document.body.textContent).not.toContain('%');

    // 勾选第一本并加入所选：走现有挂载接口，不自动挂载
    const first = document.querySelector<HTMLInputElement>('[data-testid="ref-recommend-p1"] input') as HTMLInputElement;
    await chooseRadio(first);
    await click(buttonByExactText('加入所选（1）'));
    await waitFor(
      () => fetchMock.mock.calls.some((call) => String(call[0]).endsWith('/refs/attach') && call[1]?.method === 'POST') === true,
    );
    const attachBody = bodyOfCall((input, init) => String(input).endsWith('/refs/attach') && init?.method === 'POST');
    expect(attachBody?.ref_id).toBe('p1');
    await waitFor(() => document.body.textContent?.includes('已在本作品') === true);
  });

  it('参考书推荐：没有想法时面板里直接写一句也能找；不用推荐就隐藏面板', async () => {
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '手动想法作品');
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await waitFor(() => document.querySelector('[data-testid="ref-recommend-panel"]') !== null);
    // 没想法就不该自动请求
    expect(recommendCalls.length).toBe(0);

    await fill(document.querySelector<HTMLInputElement>('#wizard-recommend-q') as HTMLInputElement, '修仙 斗法');
    await click(buttonByExactText('找相关参考书'));
    await waitFor(() => recommendCalls.length === 1);
    expect(recommendCalls[0]?.query).toBe('修仙 斗法');

    await click(document.querySelector<HTMLButtonElement>('[data-testid="ref-recommend-dismiss"]') as HTMLButtonElement);
    await waitFor(() => document.querySelector('[data-testid="ref-recommend-panel"]') === null);
    // 原有路径完好：素材池搜索框还在
    expect(document.querySelector('[data-testid="pool-search"]')).not.toBeNull();
  });

  it('参考书推荐：没有嵌入模型时给明确提示，手动路径仍可用', async () => {
    recommendResult = {
      items: [],
      remainingSlots: 10,
      limit: 10,
      profiled: 0,
      profileable: 0,
      profiling: 0,
      degraded: true,
      reason: 'no_embedding',
    };
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '降级作品');
    await fill(
      document.querySelector<HTMLTextAreaElement>('#wizard-idea') as HTMLTextAreaElement,
      '任何想法',
    );
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await waitFor(() =>
      (document.querySelector('[data-testid="ref-recommend-hint"]')?.textContent ?? '').includes('没有可用的嵌入模型'),
    );
    expect(document.querySelector('[data-testid="pool-title"]')).not.toBeNull();
  });

  it('参考书推荐：第 1 步的想法预填第 4 步的需求（仍可修改）', async () => {
    await renderApp('#/works/new');
    await fill(document.querySelector<HTMLInputElement>('#wizard-title') as HTMLInputElement, '预填作品');
    await fill(
      document.querySelector<HTMLTextAreaElement>('#wizard-idea') as HTMLTextAreaElement,
      '档案员追查记忆被篡改',
    );
    await click(buttonByText('下一步'));
    await waitForPanel('2. 参考书');
    await click(buttonByText('跳过参考书'));
    await waitForPanel('3. 档案（可选增强）');
    await waitFor(() => document.body.textContent?.includes('档案 v1') === true, 9000);
    await click(buttonByText('下一步'));
    await waitForPanel('4. 需求澄清');
    const box = document.querySelector<HTMLTextAreaElement>('#wizard-message') as HTMLTextAreaElement;
    expect(box.value).toBe('档案员追查记忆被篡改');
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
