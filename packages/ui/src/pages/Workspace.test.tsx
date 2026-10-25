// @vitest-environment jsdom
/**
 * S1-UI-04：2000 章虚拟滚动、自动保存、流式生成、检查点、成本常驻、⌘K 导出。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

let root: Root | null = null;
let container: HTMLElement;
let editorBody = '初始正文。';
let versionCounter = 1;
let savedBodies: string[] = [];
let adopted = 0;
let currentChapterNo = 1;
let exported = false;
let streamRequests = 0;
let mergedBodies: string[] = [];
let aiStyleView: Record<string, unknown> = { status: 'not_computed', report: null };
let aiStyleRunView: Record<string, unknown> = { status: 'not_computed', report: null };
let aiStyleRuns = 0;
let aiStyleGets = 0;
let searchGets = 0;
let lastSearchQuery = '';
let biblePatches: Record<string, unknown>[] = [];
let materialPosts: Record<string, unknown>[] = [];
let materialList: Record<string, unknown>[] = [];
let suggestRequests: Record<string, unknown>[] = [];
let replaceRequests: Record<string, unknown>[] = [];
let continuationRequests: Record<string, unknown>[] = [];

const now = new Date().toISOString();

function chapter(no: number): Record<string, unknown> {
  return {
    id: `c${String(no)}`,
    workId: 'w1',
    chapterNo: no,
    volumeNo: Math.ceil(no / 100),
    title: `第 ${String(no)} 章`,
    orderIndex: no,
    status: 'adopted',
    currentVersionId: `v${String(no)}`,
    adoptedVersionId: `v${String(no)}`,
    wordCount: 500,
    rowVersion: 0,
    updatedAt: now,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** S3-AI-02 ⑥：#62 的 completed 响应样例（证据按后端 top3 口径）。 */
function aiStyleCompleted(score: number, band: string, label: string, suggestion: string): Record<string, unknown> {
  return {
    status: 'completed',
    chapterId: 'c1',
    versionId: 'v1',
    detectorVersion: 'ai-style-v1',
    report: {
      version: 'ai-style-v1',
      score,
      band,
      confidence: 'medium',
      calibration: {
        version: 'ai-style-calibration-v1',
        humanBaseline: 'baseline-hash',
        method: 'ai-style-band-v1',
        corpusHash: 'corpus-hash',
        sampleCount: 412,
      },
      profile: { rhythm: 0.6, lexicon: 0.4, structure: 0.5, narrative: 0.3, fingerprint: 0.2, voiceDrift: 0.45 },
      evidence: [
        {
          kind: 'sentence_uniformity',
          label,
          quote: '她站在黑暗里，风从窗缝钻进来。',
          suggestion,
          metric: { observed: 0.31, baselineMedian: 0.52, percentile: 0.92, contribution: 0.31 },
        },
        {
          kind: 'cliche_density',
          label: '套话密度',
          quote: '空气仿佛凝固了。',
          suggestion: '换成角色特有的感官写法',
          metric: { observed: 0.05, baselineMedian: 0.01, percentile: 0.88, contribution: 0.22 },
        },
      ],
      warnings: ['text_short', 'confidence_low'],
    },
  };
}

function sseResponse(frames: readonly { event: string; data: unknown }[]): Response {
  const encoder = new TextEncoder();
  const text = frames.map((frame, index) => `id: ${String(index + 1)}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  const method = init?.method ?? 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;

  if (method === 'GET' && path === '/works/w1') return json({ id: 'w1', title: '2000 章作品', genre: '悬疑', status: 'writing', targetLength: 1000000, wordCountCached: 1000000, chapterCountCached: 2000, rowVersion: 0, createdAt: now, updatedAt: now });
  if (method === 'GET' && path === '/works/w1/chapters') {
    const cursor = Number(url.searchParams.get('cursor') ?? '0');
    const start = Number.isFinite(cursor) ? cursor : 0;
    const items = Array.from({ length: Math.min(200, 2000 - start) }, (_, index) => chapter(start + index + 1));
    const last = start + items.length;
    return json({ items, nextCursor: last < 2000 ? String(last) : null });
  }
  if (method === 'GET' && /^\/chapters\/c\d+$/u.test(path)) {
    const no = Number(path.split('/').pop()?.replace(/^c/u, '') ?? '0');
    const generated = no === 1 && streamRequests > 0;
    return json({
      chapter: chapter(no),
      currentVersion: {
        id: generated ? 'vg1' : `v${String(no)}`,
        versionNo: generated ? 2 : 1,
        body: generated ? '生成文本' : (no === currentChapterNo ? editorBody : `第${String(no)}章正文。`),
        wordCount: generated ? 2 : 500,
        origin: generated ? 'ai' : 'import',
        createdAt: now,
      },
      meta: null,
    });
  }
  if (method === 'POST' && path === '/chapters/c1/versions') {
    savedBodies.push(String(body?.body ?? ''));
    versionCounter += 1;
    return json({
      version: { id: `v${String(versionCounter)}`, versionNo: versionCounter, body: String(body?.body ?? ''), wordCount: 5, origin: 'human', createdAt: now },
      chapter: chapter(1),
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/generations') {
    return json({ generationId: 'g1', taskId: 't1', deduped: false }, 202);
  }
  if (method === 'GET' && path === '/generations/g1/stream') {
    streamRequests += 1;
    return sseResponse([
      { event: 'meta', data: { generationId: 'g1', chapterId: 'c1' } },
      { event: 'phase', data: { role: 'writer', status: 'started' } },
      { event: 'token', data: { i: 0, text: '生成' } },
      { event: 'token', data: { i: 1, text: '文本' } },
      { event: 'consistency', data: { open: 1, issues: [{ id: 'i1', dimension: 'char', severity: 'warn', quote: '她站在黑暗里', evidence: {} }] } },
      { event: 'style', data: { metrics: { sentenceCv: 0.5 }, hits: 0 } },
      { event: 'cost', data: { tokensIn: 120, tokensOut: 80, costMicro: '2860000', cumulativeMicro: '2860000', budgetPct: 3.5 } },
      { event: 'done', data: { status: 'completed', versionId: 'vg1', versionNo: 2, words: 2, durationMs: 100 } },
    ]);
  }
  if (method === 'GET' && path === '/chapters/c1/revisions') {
    return json({
      items: [
        {
          id: 'r1',
          versionNo: 2,
          body: '修订后的第一段。\n\n第二段保持。',
          wordCount: 16,
          wordCountUnit: 'cjk-v1',
          origin: 'ai',
          generationId: 'g1',
          createdAt: now,
          baseVersionId: 'v1',
        },
      ],
    });
  }
  if (method === 'GET' && path === '/chapters/c1/review-snapshots') return json({ items: [] });
  if (method === 'GET' && path === '/chapters/c1/ai-style') {
    aiStyleGets += 1;
    return json(aiStyleView);
  }
  if (method === 'POST' && path === '/chapters/c1/ai-style') {
    aiStyleRuns += 1;
    return json(aiStyleRunView);
  }
  if (method === 'GET' && path === '/works/w1/recovery-candidates') return json({ items: [] });
  if (method === 'GET' && path === '/tasks') return json({ items: [], nextCursor: null });
  if (method === 'POST' && path === '/chapters/c1/review-snapshots') {
    return json({
      id: 'snap-1',
      chapterId: 'c1',
      sourceVersionId: 'v1',
      sourceReviewIds: ['i1'],
      items: Array.isArray(body?.items) ? body.items : [],
      guidance: body?.guidance ?? null,
      createdAt: now,
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/revisions/r1/merge') {
    mergedBodies.push(String(body?.body ?? ''));
    return json({
      version: { id: 'v9', versionNo: 9, body: String(body?.body ?? ''), wordCount: 5, origin: 'mixed', createdAt: now },
      chapter: chapter(1),
    }, 201);
  }
  if (method === 'POST' && path === '/chapters/c1/adopt') {
    adopted += 1;
    return json({ ...chapter(1), status: 'adopted' });
  }
  if (method === 'GET' && path === '/tasks/t1') {
    return json({ task: { id: 't1', type: 'chapter_write', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null, errorMessageJson: null }, steps: [] });
  }
  if (method === 'POST' && path === '/works/w1/export') {
    exported = true;
    return json({ exportId: 'e1', status: 'queued', progress: 0 }, 202);
  }
  if (method === 'GET' && path === '/exports/e1') {
    return json({ id: 'e1', workId: 'w1', format: 'epub', status: exported ? 'completed' : 'queued', progress: exported ? 100 : 0, fileName: 'test.epub', sizeBytes: 10, wordCount: 1000000, errorCode: null });
  }
  if (method === 'GET' && path === '/search') {
    searchGets += 1;
    lastSearchQuery = url.searchParams.get('q') ?? '';
    return json({
      items: [
        {
          kind: 'ref',
          id: 'chunk-1',
          title: '第七封信',
          snippet: '玉佩内侧刻着一枚编号，被人用指甲磨过。',
          score: 0.82,
          source: { refId: 'r1', chapterId: 'rc1', chunkIdx: 3, chapterIdx: 6, routes: ['vector', 'trgm'] },
        },
        {
          kind: 'bible',
          id: 'char-1',
          title: '林晚',
          snippet: '档案员 执拗，不肯认账',
          score: null,
          source: { knowledgeKind: 'bible_character' },
        },
      ],
      degraded: false,
      routes: { refs: ['vector', 'trgm'] },
    });
  }
  if (method === 'PATCH' && /^\/works\/w1\/bible\/characters\/[\w-]+$/u.test(path)) {
    biblePatches.push(body as Record<string, unknown>);
    return json({ id: 'b1', workId: 'w1', version: 3, characters: [], world: [], timeline: [], foreshadows: [] });
  }
  if (method === 'GET' && path === '/works/w1/materials') {
    return json({ items: materialList, nextCursor: null });
  }
  if (method === 'POST' && path === '/chapters/c1/proofread') {
    return json({
      detectorVersion: 'deterministic-proofread-v1',
      scannedChars: 1200,
      petPhrases: ['缓缓'],
      inserted: 2,
      items: [
        { id: 'f1', kind: 'typo', severity: 'warn', spanStart: 0, spanEnd: 4, quote: '迫不急待', suggestion: '迫不及待', status: 'open' },
        { id: 'f2', kind: 'pet_phrase', severity: 'hint', spanStart: 8, spanEnd: 10, quote: '缓缓', suggestion: null, status: 'open' },
      ],
    });
  }
  if (method === 'POST' && path === '/style-findings/f1/feedback') {
    return json({ id: 'f1', status: 'ignored' });
  }
  if (method === 'POST' && path === '/chapters/c1/replacements/preview') {
    replaceRequests.push(body as Record<string, unknown>);
    return json({
      query: String(body?.query ?? ''),
      items: [{ start: 0, end: 2, context: '初始正文，替换测试' }],
      total: 1,
      truncated: false,
    });
  }
  if (method === 'POST' && path === '/chapters/c1/replacements/apply') {
    replaceRequests.push(body as Record<string, unknown>);
    return json({ replaced: 1, version: { versionNo: 2, body: '新版正文。' } });
  }
  if (method === 'POST' && path === '/chapters/c1/continuation') {
    continuationRequests.push(body as Record<string, unknown>);
    return json({ text: '她合上抽屉，转身走进雨里。', wordTarget: 800, durationMs: 12 });
  }
  if (method === 'POST' && path === '/chapters/c1/suggestions') {
    suggestRequests.push(body as Record<string, unknown>);
    return json({
      mode: String(body?.mode ?? 'next_beats'),
      items: ['她把信递过来。', '灯忽然灭了。'],
      durationMs: 12,
    });
  }
  if (method === 'GET' && path === '/works/w1/writing-daily') {
    return json({ points: [{ date: '2026-10-24', words: 1200 }], todayWords: 1200, streakDays: 3 });
  }
  if (method === 'GET' && path === '/works/w1/outlines') {
    return json({
      items: [
        { id: 'o1', workId: 'w1', level: 'L2', version: 1, status: 'confirmed', parentId: null, payload: null, confirmedAt: now, invalidatedReason: null },
      ],
    });
  }
  if (method === 'GET' && path === '/outlines/o1') {
    return json({
      id: 'o1',
      workId: 'w1',
      level: 'L2',
      version: 1,
      status: 'confirmed',
      parentId: null,
      payload: null,
      confirmedAt: now,
      invalidatedReason: null,
      chapters: [
        {
          id: 'oc1',
          chapterNo: 1,
          title: '第 1 章',
          events: ['初始正文被改写'],
          hook: '灯灭之后谁在数数',
          infoGain: '守夜人第一次察觉潮汐被人为改动',
          wordTarget: 1200,
          function: '爆发',
        },
      ],
    });
  }
  if (method === 'POST' && path === '/works/w1/materials') {
    materialPosts.push(body as Record<string, unknown>);
    const created = {
      id: `m-new-${String(materialPosts.length)}`,
      workId: 'w1',
      kind: String(body?.kind ?? 'snippet'),
      title: (body?.title as string | undefined) ?? null,
      content: String(body?.content ?? ''),
      tags: Array.isArray(body?.tags) ? body.tags : [],
      source: body?.source ?? null,
      createdAt: now,
      updatedAt: now,
    };
    materialList = [created, ...materialList];
    return json(created, 201);
  }
  return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: `未覆盖：${method} ${path}` }), { status: 404, headers: { 'content-type': 'application/json' } });
});

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await flush(25);
  }
}

function buttonByText(text: string, root: ParentNode = document): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find((item) => (item.textContent ?? '').trim() === text);
  if (button === undefined) throw new Error(`找不到按钮：${text}`);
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
  await flush();
}

async function press(target: EventTarget, key: string, options: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderWorkspace(): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
  await act(async () => {
    window.location.hash = '#/works/w1/workspace';
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => document.body.textContent?.includes('2000') === true, 8000);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  editorBody = '初始正文。';
  versionCounter = 1;
  savedBodies = [];
  adopted = 0;
  currentChapterNo = 1;
  exported = false;
  streamRequests = 0;
  mergedBodies = [];
  aiStyleView = { status: 'not_computed', report: null };
  aiStyleRunView = { status: 'not_computed', report: null };
  aiStyleRuns = 0;
  aiStyleGets = 0;
  searchGets = 0;
  lastSearchQuery = '';
  biblePatches = [];
  materialPosts = [];
  suggestRequests = [];
  replaceRequests = [];
  continuationRequests = [];
  materialList = [
    {
      id: 'm1',
      workId: 'w1',
      kind: 'snippet',
      title: '雾夜的灯',
      content: '灯塔的光扫过海面，像一把慢慢合上的伞。',
      tags: ['意象'],
      source: { from: '第 1 章', refId: 'c1' },
      createdAt: now,
      updatedAt: now,
    },
  ];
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

describe('S1-UI-04 工作台', () => {
  it('2000 章虚拟滚动（DOM 只渲染窗口）+ 自动保存 ≤30s', async () => {
    // 页面首次加载 10 页章节 + 恢复焦点，留足时间

    await renderWorkspace();
    expect(document.querySelectorAll('.ui-virtual__item').length).toBeLessThan(100);
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    expect(editor.value).toBe('初始正文。');
    await fill(editor, '人工修改后的正文。');
    await waitFor(() => savedBodies.length > 0, 3000);
    expect(savedBodies[0]).toBe('人工修改后的正文。');
    expect(document.body.textContent).toContain('已保存');
  }, 15000);

  it('流式生成：token 上屏、校验清单可勾选/不修改、成本常驻、检查点三动作', async () => {
    await renderWorkspace();
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.body.textContent?.includes('生成文本') === true, 5000);
    expect(document.body.textContent).toContain('本章 ¥ 2.8600');
    await click(buttonByText('校验'));
    expect(document.body.textContent).toContain('她站在黑暗里');
    const waive = buttonByText('不修改');
    expect(waive.disabled).toBe(false);
    await click(waive);
    expect(buttonByText('已选不修改')).toBeDefined();
    expect(buttonByText('确认清单（生成快照）').disabled).toBe(false);
    await click(buttonByText('检查点'));
    expect(buttonByText('采纳并继续')).toBeDefined();
    expect(buttonByText('重生成')).toBeDefined();
    expect(buttonByText('暂停')).toBeDefined();
  }, 15000);

  it('修订稿逐段确认：默认用修稿，可改「用原稿」后合并提交', async () => {
    await renderWorkspace();
    await click(buttonByText('检查点'));
    await waitFor(() => document.body.textContent?.includes('待合并修订稿') === true);
    await click(buttonByText('逐段确认'));
    await waitFor(() => document.querySelector('#merge-hunk') !== null || document.querySelectorAll('[data-testid="merge-hunk"]').length > 0);
    // 批次 6.3：改动块要显示推断对应的章纲条目与章功能
    const outlineLine = document.querySelector('[data-testid="merge-outline"]')?.textContent ?? '';
    expect(outlineLine).toContain('初始正文被改写');
    expect(outlineLine).toContain('章功能 爆发');
    expect(document.querySelector('[data-testid="merge-plan"]')?.textContent).toContain('守夜人第一次察觉潮汐');

    // 6.3 补漏：作者可以手动改「这条挂到哪个章纲条目」，也可以不挂
    const anchorSelect = document.querySelector<HTMLSelectElement>('select[aria-label="改动 1 的章纲归属"]') as HTMLSelectElement;
    expect(anchorSelect).not.toBeNull();
    await act(async () => {
      anchorSelect.value = 'none';
      anchorSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    expect(document.querySelector('[data-testid="merge-outline"]')?.textContent).toContain('章纲未对应');
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="改动 1 的选择"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    select.value = 'original';
    await act(async () => {
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    await click(buttonByText('完成合并'));
    await waitFor(() => mergedBodies.length > 0);
    expect(mergedBodies[0]).toBe('初始正文。');
  }, 15000);

  it('S3-AI-02 ⑥/§1401：生成结束后补拉 GET /ai-style，不依赖流内 risk', async () => {
    aiStyleView = aiStyleCompleted(58, 'high', '过渡词偏密', '删掉显式过渡词，用动作承接场景');
    await renderWorkspace();
    // 进章节时拉一次（loadDetail）。
    expect(aiStyleGets).toBe(1);
    await click(buttonByText('生成当前章'));
    await waitFor(() => document.querySelector('[data-testid="generation-done"]') !== null);
    // done 之后再补拉一次：风险是 done 后的旁路，前端不阻塞采纳。
    await waitFor(() => aiStyleGets >= 2);
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-score"]')?.textContent === '58');
    await click(buttonByText('检查点'));
    expect(buttonByText('采纳并继续').disabled).toBe(false);
  }, 15000);

  it('S3-AI-02 ⑥ 文风风险只读卡：分数/分档/置信度/校准/top 证据与建议', async () => {
    aiStyleView = aiStyleCompleted(62, 'high', '句长过于均匀', '拆长句，加入短句与口语停顿');
    await renderWorkspace();
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-report"]') !== null);
    expect(document.body.textContent).toContain('AI 文风风险分只提示不拦截，不是 AI 概率，也不作为验收门槛。');
    expect(document.querySelector('[data-testid="style-risk-score"]')?.textContent).toBe('62');
    expect(document.body.textContent).toContain('分档 偏高');
    expect(document.body.textContent).toContain('置信度 中');
    expect(document.body.textContent).toContain('F0 基线分档');
    expect(document.querySelectorAll('[data-testid="style-risk-evidence"]').length).toBe(2);
    expect(document.body.textContent).toContain('句长过于均匀');
    expect(document.body.textContent).toContain('她站在黑暗里，风从窗缝钻进来。');
    expect(document.body.textContent).toContain('建议：拆长句，加入短句与口语停顿');
    expect(document.body.textContent).toContain('人类基线分位 92%');
    expect(document.body.textContent).toContain('正文偏短，结论仅供参考');
    expect(document.body.textContent).toContain('置信度低');
    // 只读：卡内不得出现可编辑控件
    const card = document.querySelector('[data-testid="style-risk-card"]') as HTMLElement;
    expect(card.querySelector('textarea')).toBeNull();
    expect(card.querySelector('input')).toBeNull();
  }, 15000);

  it('S3-AI-02 ⑥/⑦ skipped（缺基线校准）给中文原因，且不拦截「采纳并继续」', async () => {
    aiStyleView = { status: 'skipped', reason: 'calibration_missing', report: null };
    await renderWorkspace();
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-skipped"]') !== null);
    expect(document.body.textContent).toContain('缺少作者人类基线校准文件');
    expect(document.body.textContent).toContain('不影响本章采纳');
    expect(document.querySelector('[data-testid="style-risk-report"]')).toBeNull();
    await click(buttonByText('检查点'));
    expect(buttonByText('采纳并继续').disabled).toBe(false);
  }, 15000);

  it('S3-AI-02 ⑥ 重新检测：POST /chapters/c1/ai-style 后渲染新报告', async () => {
    aiStyleView = { status: 'not_computed', report: null };
    aiStyleRunView = aiStyleCompleted(81, 'very_high', '段尾总结味', '删掉总结句，让场景自己收尾');
    await renderWorkspace();
    await click(buttonByText('文风风险'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-empty"]') !== null);
    expect(document.body.textContent).toContain('本章还没有文风风险诊断，可点「重新检测」。');
    await click(buttonByText('重新检测'));
    await waitFor(() => document.querySelector('[data-testid="style-risk-score"]')?.textContent === '81');
    expect(document.body.textContent).toContain('分档 很高');
    expect(document.body.textContent).toContain('建议：删掉总结句，让场景自己收尾');
    expect(aiStyleRuns).toBe(1);
    const posted = fetchMock.mock.calls.some(
      ([input, init]) => String(input).endsWith('/api/v1/chapters/c1/ai-style') && (init?.method ?? 'GET') === 'POST',
    );
    expect(posted).toBe(true);
    expect(buttonByText('重新检测').disabled).toBe(false);
  }, 15000);

  it('S3-UI-01 选中词 → 快捷检索抽屉给出参考片段与设定条目', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') as HTMLTextAreaElement;
    await act(async () => {
      editor.focus();
      editor.selectionStart = 0;
      editor.selectionEnd = 2;
    });
    await act(async () => {
      editor.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    await waitFor(() => document.querySelector('[data-testid="search-item"]') !== null);
    expect(lastSearchQuery).toBe('初始');
    expect(searchGets).toBe(1);
    const text = document.body.textContent ?? '';
    expect(text).toContain('玉佩内侧刻着一枚编号');
    expect(text).toContain('参考书片段');
    expect(text).toContain('设定条目');
    // 来源标注必须落到具体章：参考书第 7 章（chapterIdx 从 0 计）。
    expect(text).toContain('参考书《第七封信》第 7 章');
  }, 15000);

  it('S3-UI-01 插入引用带来源标注，且不覆盖既有正文', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') as HTMLTextAreaElement;
    // 先选中一个真实区间作为检索词（折叠选区不应触发检索）。
    await act(async () => {
      editor.focus();
      editor.selectionStart = 0;
      editor.selectionEnd = 2;
    });
    await click(buttonByText('检索选中词'));
    await waitFor(() => document.querySelector('[data-testid="search-item"]') !== null);
    // 插入位置改到文末，验证是追加而不是覆盖。
    await act(async () => {
      editor.focus();
      editor.selectionStart = editor.value.length;
      editor.selectionEnd = editor.value.length;
    });
    const items = [...document.querySelectorAll<HTMLElement>('[data-testid="search-item"]')];
    const refItem = items.find((item) => (item.textContent ?? '').includes('玉佩内侧')) as HTMLElement;
    await click(buttonByText('插入并标注来源', refItem));
    await waitFor(() => (document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]')?.value ?? '').includes('来源：参考书'));
    const value = (document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]') as HTMLTextAreaElement).value;
    expect(value.startsWith('初始正文。')).toBe(true);
    expect(value).toContain('玉佩内侧刻着一枚编号，被人用指甲磨过。');
    expect(value).toContain('（来源：参考书《第七封信》第 7 章）');
    // 插入即触发自动保存链路（未保存 → 落库）。
    await waitFor(() => savedBodies.length > 0);
    expect(savedBodies[savedBodies.length - 1]).toContain('来源：参考书');
  }, 20000);

  it('S3-UI-01 设定速查保存：PATCH #18，并提示「仅对后续章节生效」', async () => {
    await renderWorkspace();
    await click(buttonByText('检索选中词'));
    await fill(document.querySelector<HTMLInputElement>('[aria-label="检索词"]') as HTMLInputElement, '玉佩');
    await click(buttonByText('检索'));
    await waitFor(() => document.querySelector('[data-testid="search-item"]') !== null);
    const items = [...document.querySelectorAll<HTMLElement>('[data-testid="search-item"]')];
    const bibleItem = items.find((item) => (item.textContent ?? '').includes('林晚')) as HTMLElement;
    await click(buttonByText('编辑人物特质', bibleItem));
    const input = document.querySelector<HTMLInputElement>('[aria-label="人物特质编辑"]') as HTMLInputElement;
    await fill(input, '执拗，不肯认账，随身带玉佩');
    await click(buttonByText('保存设定', bibleItem));
    await waitFor(() => biblePatches.length === 1);
    expect(biblePatches[0]).toEqual({ traits: '执拗，不肯认账，随身带玉佩' });
    await waitFor(() => document.body.textContent?.includes('仅对后续章节生效') === true);
    expect(document.body.textContent).toContain('已写过的章节不会回改');
    // 保存后重新检索取服务端结果，不在本地拼字符串。
    expect(searchGets).toBe(2);
  }, 20000);

  it('⌘K：采纳当前章 + 打开导出（范围/格式/下载链接）', async () => {
    await renderWorkspace();
    await press(window, 'k', { ctrlKey: true });
    let input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '采纳当前章');
    await press(input, 'Enter');
    await waitFor(() => adopted > 0);
    await waitFor(() => document.body.textContent?.includes('第 2 章') === true);

    await press(window, 'k', { ctrlKey: true });
    input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '导出作品');
    await press(input, 'Enter');
    await waitFor(() => document.querySelector('#export-scope') !== null);
    await click(buttonByText('开始导出'));
    await waitFor(() => document.body.textContent?.includes('completed') === true);
    const link = [...document.querySelectorAll<HTMLAnchorElement>('a')].find((item) => item.textContent?.includes('下载'));
    expect(link?.getAttribute('href')).toContain('/exports/e1/download');
    expect(exported).toBe(true);
  }, 15000);

  it('批次 1.4：选中正文存为素材，来源记到当前章', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(0, 4);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });
    await click(buttonByText('存素材'));
    await waitFor(() => document.querySelector('#material-draft-content') !== null);
    expect(document.querySelector<HTMLTextAreaElement>('#material-draft-content')?.value).toBe('初始正文');
    await fill(document.querySelector<HTMLInputElement>('#material-draft-title') as HTMLInputElement, '开场句');
    await fill(document.querySelector<HTMLInputElement>('#material-draft-tags') as HTMLInputElement, '开场、氛围');
    await click(buttonByText('保存素材'));
    await waitFor(() => materialPosts.length === 1);
    expect(materialPosts[0]).toMatchObject({
      kind: 'snippet',
      content: '初始正文',
      title: '开场句',
      tags: ['开场', '氛围'],
      source: { from: '第 1 章', refId: 'c1' },
    });
    await waitFor(() => document.body.textContent?.includes('已存入素材') === true);
  }, 20000);

  it('批次 1.4：空白选区点「存素材」明确拒绝，不发请求', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.setSelectionRange(2, 2);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });
    await click(buttonByText('存素材'));
    await waitFor(() => document.body.textContent?.includes('先选中一段正文') === true);
    expect(document.querySelector('#material-draft-content')).toBeNull();
    expect(materialPosts).toHaveLength(0);
  }, 20000);

  it('批次 1.4：素材库抽屉把素材插到光标处', async () => {
    await renderWorkspace();
    await click(buttonByText('素材库'));
    await waitFor(() => document.querySelector('[data-testid="material-pick"]') !== null);
    expect(document.body.textContent).toContain('灯塔的光扫过海面');
    await click(buttonByText('插入'));
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await waitFor(() => editor.value.includes('灯塔的光扫过海面'));
    // 光标默认在 0，插入应落在正文最前面，而不是覆盖
    expect(editor.value).toBe('灯塔的光扫过海面，像一把慢慢合上的伞。初始正文。');
    await waitFor(() => document.body.textContent?.includes('已插入到光标处') === true);
  }, 20000);

  it('批次 2.1：⌘Enter 进专注只留稿纸与进度条，Esc 退出恢复三栏', async () => {
    await renderWorkspace();
    expect(document.querySelector('[aria-label="章节树"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="智能体面板"]')).not.toBeNull();

    await press(window, 'Enter', { ctrlKey: true });
    const bar = document.querySelector('[data-testid="focus-bar"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(document.querySelector('[aria-label="章节树"]')).toBeNull();
    expect(document.querySelector('[aria-label="智能体面板"]')).toBeNull();
    // 目标字数来自章纲 wordTarget=1200，正文字数实时算
    expect(document.querySelector('[data-testid="focus-progress"]')?.textContent).toContain('/ 1200 字');

    // 专注中仍能写：编辑框还在
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await fill(editor, '专注里继续写一段。');
    expect(document.querySelector('[data-testid="focus-progress"]')?.textContent).toContain('本章 9');

    await press(window, 'Escape');
    expect(document.querySelector('[data-testid="focus-bar"]')).toBeNull();
    expect(document.querySelector('[aria-label="章节树"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="智能体面板"]')).not.toBeNull();
  }, 20000);

  it('批次 2.2：专注期间非致命通知只涨角标，退出时一次性交代', async () => {
    await renderWorkspace();
    await press(window, 'Enter', { ctrlKey: true });
    expect(document.querySelector('[data-testid="focus-bar"]')).not.toBeNull();

    // 采纳是成功类通知：专注中不应弹出
    await press(window, 'k', { ctrlKey: true });
    const input = document.querySelector<HTMLInputElement>('.command-input') as HTMLInputElement;
    await fill(input, '采纳当前章');
    await press(input, 'Enter');
    await waitFor(() => document.querySelector('[data-testid="focus-quiet"]') !== null);
    expect(document.querySelector('[data-testid="focus-quiet"]')?.textContent).toBe('1');
    expect(document.body.textContent).not.toContain('本章已采纳');

    await press(window, 'Escape');
    await waitFor(() => document.body.textContent?.includes('专注期间 1 条通知') === true);
    expect(document.body.textContent).toContain('最近一条：本章已采纳');
  }, 20000);

  it('批次 2.3：章节树按卷分组，行内带章纲摘要与字数', async () => {
    await renderWorkspace();
    await waitFor(() => document.querySelector('[data-testid="volume-row"]') !== null);
    const volumes = [...document.querySelectorAll<HTMLElement>('[data-testid="volume-row"]')];
    expect(volumes.length).toBeGreaterThan(0);
    expect(volumes[0]?.textContent).toContain('第 1 卷');
    expect(volumes[0]?.textContent).toContain('完成 100/100');

    await waitFor(() => document.querySelector('[data-testid="chapter-summary"]') !== null);
    const summary = document.querySelector<HTMLElement>('[data-testid="chapter-summary"]')?.textContent ?? '';
    expect(summary).toContain('守夜人第一次察觉潮汐被人为改动');
  }, 20000);

  it('批次 2.4：今日目标条显示今日字数/连续天数，目标可改并记住；专注中也可看', async () => {
    await renderWorkspace();
    await waitFor(() => (document.querySelector('[data-testid="daily-bar"]')?.textContent ?? '').includes('1200'));
    const bar = document.querySelector<HTMLElement>('[data-testid="daily-bar"]') as HTMLElement;
    expect(bar.textContent).toContain('今日 1200 / 2000 字');
    expect(bar.textContent).toContain('连续更新 3 天');

    await fill(document.querySelector<HTMLInputElement>('#daily-target') as HTMLInputElement, '1500');
    expect(localStorage.getItem('novel:daily-target')).toBe('1500');
    expect(document.querySelector('[data-testid="daily-bar"]')?.textContent).toContain('/ 1500 字');

    await press(window, 'Enter', { ctrlKey: true });
    expect(document.querySelector('[data-testid="focus-daily"]')?.textContent).toContain('今日 1200 字');
  }, 20000);

  it('批次 2.5：打字机滚动是开关且记住本机偏好', async () => {
    await renderWorkspace();
    const label = [...document.querySelectorAll('label')].find((item) => item.textContent?.includes('打字机')) as HTMLElement;
    const box = label.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.checked).toBe(false);
    await click(box);
    expect(localStorage.getItem('novel:typewriter')).toBe('1');
    expect(box.checked).toBe(true);
  }, 20000);

  it('3.3 消费端：续写面板生成预览，插入只走编辑器（不直接写库）', async () => {
    await renderWorkspace();
    await click(buttonByText('续写'));
    await waitFor(() => document.querySelector('#cont-tail') !== null);
    // 默认带上正文结尾
    expect((document.querySelector<HTMLTextAreaElement>('#cont-tail') as HTMLTextAreaElement).value).toContain('初始正文');
    await fill(document.querySelector<HTMLTextAreaElement>('#cont-tail') as HTMLTextAreaElement, '雨落在旧档案馆的瓦上，林晚把最后一封信收进抽屉，她记得这封信的字迹。');
    await fill(document.querySelector<HTMLInputElement>('#cont-change') as HTMLInputElement, '林晚决定离开');
    await fill(document.querySelector<HTMLInputElement>('#cont-next') as HTMLInputElement, '让钥匙出现');
    await click(buttonByText('生成续写'));

    await waitFor(() => document.querySelector('[data-testid="continuation-text"]') !== null);
    expect(continuationRequests[0]).toMatchObject({
      sceneChange: '林晚决定离开',
      nextBeat: '让钥匙出现',
      wordTarget: 800,
    });
    expect(document.body.textContent).toContain('她合上抽屉');
    // 生成阶段不写版本
    expect(savedBodies).toHaveLength(0);

    await click(buttonByText('插入到末尾'));
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await waitFor(() => editor.value.includes('她合上抽屉'));
    expect(editor.value).toContain('初始正文');
    await waitFor(() => savedBodies.length > 0, 3000);
    expect(savedBodies[savedBodies.length - 1]).toContain('她合上抽屉');
  }, 20000);

  it('批次 5：选中正文唤出局部建议，采纳后写回正文', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(0, 4);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });

    await click(buttonByText('建议'));
    await waitFor(() => document.querySelectorAll('[data-testid="suggest-item"]').length === 2);
    expect(suggestRequests[0]?.selection).toBe('初始正文');
    expect(suggestRequests[0]?.mode).toBe('next_beats');
    expect(document.querySelector('[data-testid="suggest-selection"]')?.textContent).toContain('初始正文');

    await click(buttonByText('插入'));
    const after = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    await waitFor(() => after.value.includes('她把信递过来。'));
    // 走向类是「追加在选区之后」，不是覆盖原文
    expect(after.value).toContain('初始正文');
    expect(document.querySelector('[data-testid="suggest-item"]')).toBeNull();
  }, 20000);

  it('批次 5：没有选区就点建议 → 明确提示且不发请求', async () => {
    await renderWorkspace();
    const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节正文"]') as HTMLTextAreaElement;
    editor.setSelectionRange(2, 2);
    await act(async () => {
      editor.dispatchEvent(new Event('select', { bubbles: true }));
      await Promise.resolve();
    });
    await click(buttonByText('建议'));
    await waitFor(() => document.body.textContent?.includes('先选中一段正文') === true);
    expect(suggestRequests).toHaveLength(0);
  }, 20000);

  it('批次 6.1：校对列出问题，忽略后从列表消失（重算不再提示）', async () => {
    await renderWorkspace();
    await click(buttonByText('校对'));
    await waitFor(() => document.querySelectorAll('[data-testid="proof-item"]').length === 2);
    expect(document.body.textContent).toContain('迫不急待');
    expect(document.body.textContent).toContain('迫不及待');
    expect(document.body.textContent).toContain('缓缓');

    await click(buttonByText('忽略'));
    await waitFor(() => document.querySelectorAll('[data-testid="proof-item"]').length === 1);
    expect(document.body.textContent).not.toContain('迫不急待');
  }, 20000);

  it('批次 6.2：替换先预览命中，再按 span 应用（产新版本）', async () => {
    await renderWorkspace();
    await click(buttonByText('替换'));
    await fill(document.querySelector<HTMLInputElement>('input[aria-label="查找"]') as HTMLInputElement, '初始');
    await fill(document.querySelector<HTMLInputElement>('input[aria-label="替换为"]') as HTMLInputElement, '新版');
    await click(buttonByText('预览'));
    await waitFor(() => document.querySelectorAll('[data-testid="replace-match"]').length === 1);
    expect(replaceRequests[0]?.query).toBe('初始');

    await click(buttonByText('应用选中'));
    await waitFor(() => replaceRequests.length === 2, 2000);
    // 落库由 loadDetail 刷新，saveState 会被重置；以完成提示为准
    await waitFor(() => document.body.textContent?.includes('产生新版本（1 处）') === true);
    const apply = replaceRequests[1] as { replacement?: string; spans?: { start: number; end: number }[] };
    expect(apply.replacement).toBe('新版');
    expect(apply.spans).toEqual([{ start: 0, end: 2 }]);
  }, 20000);
});
