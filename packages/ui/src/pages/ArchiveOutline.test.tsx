// @vitest-environment jsdom
/**
 * S1-UI-03：档案四类编辑保存新版本；L0 十字段校验；改上级失效与 L2 创作门禁。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import type { ArchiveSummary, ArchiveView, OutlineDetailView, OutlineView } from '../api/client';

let archive: ArchiveView;
let outlines: OutlineView[];
let l2Detail: OutlineDetailView;
/** 参考书面板的假数据：`participate` 由 PATCH 改写，用来验逐本开关与数量上限提示。 */
const REF_CAP = 2;
function refRow(id: string, title: string, participate: boolean): Record<string, unknown> {
  return {
    id,
    title,
    format: 'txt',
    sizeBytes: 1024,
    wordCount: 1000,
    chapterCount: 3,
    excludedChapters: 0,
    status: 'ready',
    errorCode: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    participate,
  };
}
let refRows: Record<string, unknown>[] = [];
/** 素材池（全库共享的书）桩数据；`attached` 由 refRows 推导，模拟服务端联表结果。 */
let libraryRows: Record<string, unknown>[] = [
  {
    id: 'r11',
    title: '池中书',
    format: 'txt',
    sizeBytes: 2048,
    wordCount: 123456,
    chapterCount: 42,
    excludedChapters: 1,
    status: 'ready',
    errorCode: null,
    createdAt: '2026-10-01T00:00:00.000Z',
  },
];
/** 按书分档桩数据：`refId → 该书最新档案`；为空表示没有按书归档的档案。 */
let archivesByRef: Record<string, ArchiveView> = {};
/** 自有稿件档案（`ref_id=null` 且 `source_kind=own_manuscript`）。 */
let ownArchive: ArchiveView | null = null;
/**
 * 档案确认状态与确认请求次数：`archives.status` 的 confirmed 值建表就有，
 * 但接线之前全仓没有写入方，作品状态机的 draft→planning 因此永远进不去。
 */
let archiveStatus: 'draft' | 'confirmed' = 'draft';
const confirmCalls: { id: string; confirmed: boolean }[] = [];
/**
 * 待确认实体提案：档案页的审批面板用它。
 * `batchDecideCalls` 记录批量裁决请求——作者点「批准所选 N 条」必须只发**一个**请求，
 * 逐条发就成了逐条克隆整份设定圣经。
 */
let proposalRows: Record<string, unknown>[] = [];
const batchDecideCalls: { ids: readonly string[]; decision: string }[] = [];
/** 抽取任务的逐轮状态：非空时 GET /tasks/t-archive 按游标返回，测试调 advanceArchiveTask() 推进。 */
let archiveTaskQueue: Record<string, unknown>[] = [];
let archiveTaskCursor = 0;
function advanceArchiveTask(): void {
  archiveTaskCursor += 1;
}
/** 「续写」/「仿写」两个标签的桩数据：切标签才会挂载对应面板，路由见 fetchMock 末段。 */
let sequelProgress: Record<string, unknown>;
let fusionPlansView: Record<string, unknown>;
let workRow: Record<string, unknown>;
let root: Root | null = null;
let container: HTMLElement;

const now = new Date().toISOString();

function baseOutline(partial: Partial<OutlineView> & Pick<OutlineView, 'id' | 'level' | 'version' | 'status'>): OutlineView {
  return {
    workId: 'w1',
    parentId: null,
    payload: null,
    confirmedAt: null,
    invalidatedReason: null,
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

  if (method === 'GET' && path === '/works/w1/archives/latest') {
    if (url.searchParams.get('source') === 'own') {
      return ownArchive === null ? failure('E_NOT_FOUND', '尚无自有档案', 404) : json(ownArchive);
    }
    const refId = url.searchParams.get('ref_id');
    const perBook = refId === null ? null : archivesByRef[refId];
    return json(perBook ?? archive);
  }
  if (method === 'GET' && path === '/works/w1/archive-extractions/latest') {
    return json({
      run: {
        id: 'run-1',
        status: 'completed',
        totalChapters: 4,
        doneChapters: 2,
        skippedChapters: 0,
        errorCode: null,
      },
      source: 'own',
      remainingChapters: 2,
    });
  }
  if (method === 'GET' && path === '/works/w1/archives') {
    const items: ArchiveSummary[] = Object.entries(archivesByRef).map(([refId, item]) => ({
      id: item.id,
      refId,
      refTitle: String(refRows.find((row) => row.id === refId)?.title ?? refId),
      version: item.version,
      status: 'draft',
      sourceKind: item.sourceKind,
      updatedAt: now,
      characters: item.characters.length,
      world: item.world.length,
      samples: 0,
    }));
    if (ownArchive !== null) {
      items.unshift({
        id: ownArchive.id,
        refId: null,
        refTitle: '自有稿件',
        version: ownArchive.version,
        status: 'draft',
        sourceKind: 'own_manuscript',
        updatedAt: now,
        characters: ownArchive.characters.length,
        world: ownArchive.world.length,
        samples: 0,
      });
    }
    return json({ items });
  }
  if (method === 'GET' && path === '/works/w1/refs') {
    return json({
      items: refRows,
      count: refRows.length,
      limit: 10,
      participating: refRows.filter((row) => row.participate === true).length,
      refCount: REF_CAP,
    });
  }
  if (method === 'GET' && path === '/works/w1/ref-library') {
    const q = url.searchParams.get('q');
    const picked =
      q === null || q === ''
        ? libraryRows
        : libraryRows.filter((row) => String(row.title).includes(q));
    const items = picked.map((row) => {
      const mounted = refRows.find((ref) => ref.id === row.id);
      return {
        ...row,
        attached: mounted !== undefined,
        participate: mounted?.participate === true,
        workCount: mounted === undefined ? 0 : 1,
      };
    });
    return json({
      items,
      total: items.length,
      attached: refRows.length,
      limit: 10,
      refCount: REF_CAP,
      participating: refRows.filter((row) => row.participate === true).length,
    });
  }
  if (method === 'POST' && path === '/works/w1/refs/attach') {
    const refId = typeof body?.ref_id === 'string' ? body.ref_id : '';
    if (refId === '') return failure('E_VALIDATION', 'ref_id 不能为空');
    const poolRow = libraryRows.find((row) => row.id === refId);
    if (poolRow === undefined) return failure('E_NOT_FOUND', `参考书 ${refId} 不存在`, 404);
    const mounted = refRows.find((row) => row.id === refId);
    if (mounted !== undefined) {
      return json({ refId, attached: true, alreadyAttached: true, participate: mounted.participate === true });
    }
    if (refRows.length >= 10) {
      return failure('E_LIMIT_EXCEEDED', '每部作品最多 10 本参考书（当前 10 本）：先摘除一本再挂载', 422);
    }
    const participating = refRows.filter((row) => row.participate === true).length;
    const participate = participating < REF_CAP;
    refRows = [...refRows, refRow(refId, String(poolRow.title), participate)];
    return json({
      refId,
      attached: true,
      alreadyAttached: false,
      participate,
      ...(participate ? {} : { reason: `参与融合已达 ${String(REF_CAP)} 本上限，本书已挂载但未参与` }),
    });
  }
  const refDetach = /^\/works\/(w\d+)\/refs\/(r\d+)\/detach$/u.exec(path);
  if (method === 'POST' && refDetach !== null) {
    const id = refDetach[2] as string;
    refRows = refRows.filter((row) => row.id !== id);
    return json({ refId: id, detached: true, otherWorks: 0 });
  }
  const refToggle = /^\/works\/(w\d+)\/refs\/(r\d)$/u.exec(path);
  if (method === 'PATCH' && refToggle !== null) {
    const id = refToggle[2] as string;
    const next = body?.participate === true;
    const current = refRows.find((row) => row.id === id);
    if (next && current?.participate !== true && refRows.filter((row) => row.participate === true).length >= REF_CAP) {
      return failure(
        'E_LIMIT_EXCEEDED',
        `参与融合的参考书已达上限 ${String(REF_CAP)} 本（当前 ${String(REF_CAP)} 本）：先关掉另一本，或到设置页调整「参考书数量」`,
        422,
      );
    }
    refRows = refRows.map((row) => (row.id === id ? { ...row, participate: next } : row));
    return json({ refId: id, participate: next });
  }
  if (method === 'POST' && path === '/works/w1/archives') {
    const source =
      body?.source === 'own' || body?.source_kind === 'own_manuscript' ? 'own' : 'reference';
    if (source === 'own') {
      // 自有档案不挂书：抽完后走 latest?source=own
      ownArchive = {
        ...archive,
        id: 'a-own',
        refId: null,
        sourceKind: 'own_manuscript',
        plotSummary: '自有稿件的梗概',
      };
    }
    return json({
      taskId: 't-archive',
      runId: 'run-archive',
      totalChapters: 1,
      batchChapters: 1,
      source,
      resumed: body?.resume_run_id !== undefined,
    });
  }
  if (method === 'GET' && path === '/tasks/t-archive') {
    // 游标式任务状态：测试推进游标才换状态，不依赖 1500ms 轮询的真实时序（全量套件下定时器会被挤兑）
    const task =
      archiveTaskQueue.length === 0
        ? { id: 't-archive', status: 'completed', errorCode: null }
        : archiveTaskQueue[Math.min(archiveTaskCursor, archiveTaskQueue.length - 1)];
    return json({ task });
  }
  if (method === 'GET' && path === '/works/w1/archive-extractions/run-archive') {
    return json({ run: { doneChapters: 1, skippedChapters: 0 }, steps: [] });
  }
  if (method === 'POST' && path === '/works/w1/archives/a1/versions') {
    archive = {
      ...archive,
      version: archive.version + 1,
      rowVersion: archive.rowVersion + 1,
      plotSummary: typeof body?.plot === 'string' ? body.plot : archive.plotSummary,
      characters: Array.isArray(body?.characters)
        ? (body.characters as Record<string, unknown>[]).map((item) => ({
            name: String(item.name ?? ''),
            role: typeof item.role === 'string' ? item.role : null,
            identity: typeof item.identity === 'string' ? item.identity : null,
            traits: typeof item.traits === 'string' ? item.traits : null,
          }))
        : archive.characters,
      world: Array.isArray(body?.world)
        ? (body.world as Record<string, unknown>[]).map((item) => ({
            name: String(item.name ?? ''),
            rule: typeof item.rule === 'string' ? item.rule : null,
            taboo: typeof item.taboo === 'string' ? item.taboo : null,
          }))
        : archive.world,
      style:
        typeof body?.style === 'object' && body.style !== null
          ? (body.style as ArchiveView['style'])
          : archive.style,
    };
    return json(archive);
  }

  if (method === 'GET' && path === '/works/w1/sequel') return json(sequelProgress);
  if (method === 'GET' && path === '/works/w1/fusion-plans') return json(fusionPlansView);
  if (method === 'GET' && path === '/works/w1') return json(workRow);

  if (method === 'GET' && path === '/works/w1/outlines') return json({ items: outlines });
  if (method === 'GET' && path === '/outlines/o2') {
    const l2 = outlines.find((item) => item.id === 'o2') as OutlineView;
    return json({ ...l2Detail, status: l2.status, version: l2.version });
  }
  if (method === 'PATCH' && path === '/outlines/o0') {
    const current = outlines.find((item) => item.id === 'o0') as OutlineView;
    const updated: OutlineView = {
      ...current,
      version: current.version + 1,
      status: 'draft',
      payload: (body?.payload as Record<string, unknown> | undefined) ?? current.payload,
    };
    outlines = outlines
      .map((item) => (item.id === 'o0' ? updated : item))
      .map((item) =>
        item.level === 'L1' || item.level === 'L2'
          ? { ...item, status: 'invalidated' as const, invalidatedReason: '上级大纲已更新' }
          : item,
      );
    return json(updated);
  }
  if (method === 'POST' && path === '/outlines/o2/confirm') {
    const l2 = outlines.find((item) => item.id === 'o2') as OutlineView;
    if (l2.status === 'invalidated') return failure('E_STATE_CONFLICT', 'L2 已失效', 409);
    const updated: OutlineView = { ...l2, status: 'confirmed', confirmedAt: now };
    outlines = outlines.map((item) => (item.id === 'o2' ? updated : item));
    return json(updated);
  }
  if (method === 'GET' && path === '/works/w1/entity-proposals') {
    return json({ items: proposalRows });
  }
  if (method === 'POST' && path === '/entity-proposals/decide-batch') {
    const ids = Array.isArray(body?.['ids']) ? (body?.['ids'] as string[]) : [];
    batchDecideCalls.push({ ids, decision: String(body?.['decision'] ?? '') });
    return json({ approved: ids.length, rejected: 0, skipped: 0, bible: null });
  }
  // 确认档案（服务端顺带把作品从草稿推进到规划中）
  const archiveConfirm = /^\/archives\/([^/]+)\/confirm$/u.exec(path);
  if (method === 'POST' && archiveConfirm !== null) {
    const confirmed = body?.['confirmed'] !== false;
    archiveStatus = confirmed ? 'confirmed' : 'draft';
    confirmCalls.push({ id: archiveConfirm[1] as string, confirmed });
    return json({
      archive: { ...archive, status: archiveStatus },
      workStatusTransitioned: confirmed,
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
    (item.textContent ?? '').trim() === text,
  );
  if (button === undefined) throw new Error(`找不到按钮：${text}`);
  return button;
}

/** 同一列里有多本「摘除」/「挂载」按钮，按 aria-label 才能点到书对应的那一颗。 */
function buttonByLabel(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.getAttribute('aria-label') === label,
  );
  if (button === undefined) throw new Error(`找不到 aria-label=${label} 的按钮`);
  return button;
}

function chipByText(fragment: string): HTMLButtonElement {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) =>
    (item.textContent ?? '').includes(fragment),
  );
  if (button === undefined) throw new Error(`找不到含「${fragment}」的按钮`);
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

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  localStorage.clear();
  archive = {
    id: 'a1',
    workId: 'w1',
    refId: null,
    version: 1,
    rowVersion: 0,
    sourceKind: 'reference',
    status: archiveStatus,
    plotSummary: '初始梗概',
    characters: [{ id: 'c1', name: '林晚', role: '主角', identity: '档案员', traits: '冷静' }],
    world: [{ id: 'w1', name: '记忆档案馆', rule: '记忆可存档', taboo: null }],
    style: { avgSentenceLen: 18.5, sentenceCv: 0.5, dialogueRatio: 0.3, pov: '第三人称', paragraphRhythm: '短句' },
  };
  archivesByRef = {};
  ownArchive = null;
  archiveStatus = 'draft';
  confirmCalls.length = 0;
  refRows = [];
  proposalRows = [];
  batchDecideCalls.length = 0;
  archiveTaskQueue = [];
  archiveTaskCursor = 0;
  sequelProgress = {
    originKind: 'new',
    source: null,
    chapterCount: 4,
    maxChapterNo: 4,
    nextChapterNo: 5,
    analyzedThroughChapterNo: 4,
    summarizedChapters: 4,
    pendingSummaryChapters: 0,
    recap: null,
    threads: { total: 0, pending: 0 },
    lastRun: null,
  };
  fusionPlansView = {
    latest: null,
    adopted: null,
    effectiveRefIds: [],
    excluded: [],
    refCount: 2,
    imitationStrength: 'medium',
    attachedCount: 0,
  };
  workRow = {
    id: 'w1',
    title: '记忆档案馆',
    genre: '悬疑',
    status: 'writing',
    targetLength: null,
    wordCount: 100000,
    chapterCount: 4,
    rowVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
  const payload = {
    genre: '悬疑',
    theme: '记忆与身份',
    centralConflict: '追查被篡改的记忆',
    ending: '保留残缺的真实',
    pov: '第三人称限知',
    pacing: '冷静克制，慢热',
    lengthTarget: '80 万字',
    mainCharacters: ['林晚', '周沉'],
    worldHook: '记忆可以实体化存档',
    sellingPoint: '档案员视角的悬疑',
  };
  outlines = [
    baseOutline({ id: 'o0', level: 'L0', version: 1, status: 'confirmed', payload, confirmedAt: now }),
    baseOutline({ id: 'o1', level: 'L1', version: 1, status: 'confirmed', parentId: 'o0', payload: { volumes: [] }, confirmedAt: now }),
    baseOutline({ id: 'o2', level: 'L2', version: 1, status: 'draft', parentId: 'o1', payload: {} }),
  ];
  l2Detail = {
    ...(outlines[2] as OutlineView),
    chapters: [
      { id: 'oc1', chapterNo: 1, title: '雨停之后', events: [], hook: '档案上是她自己的名字' },
      { id: 'oc2', chapterNo: 2, title: '匿名档案', events: [], hook: null },
    ],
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

describe('S1-UI-03 档案页 / 大纲页', () => {
  it('待确认实体勾选后一次批准：只发一个请求，剩下的那条留在列表里', async () => {
    proposalRows = [
      { id: 'p1', refId: null, kind: 'character', name: '林晚', payload: { role: '档案员' }, status: 'pending' },
      { id: 'p2', refId: null, kind: 'character', name: '沈鸦', payload: { role: '情报贩子' }, status: 'pending' },
      { id: 'p3', refId: null, kind: 'world', name: '夜间档案馆', payload: { rule: '只在夜间开放' }, status: 'pending' },
    ];
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('待确认实体 3') === true);

    const approveSelected = document.querySelector<HTMLButtonElement>(
      '[data-testid="entity-proposal-approve-selected"]',
    ) as HTMLButtonElement;
    // 一条都没勾时批量按钮不可点：不要让作者点了没反应，也不知道为什么
    expect(approveSelected.hasAttribute('disabled')).toBe(true);

    await click(document.querySelector('[data-testid="entity-proposal-pick-p1"]') as HTMLElement);
    await click(document.querySelector('[data-testid="entity-proposal-pick-p3"]') as HTMLElement);
    expect(approveSelected.textContent ?? '').toContain('2');

    await click(approveSelected);
    await waitFor(() => batchDecideCalls.length === 1);
    expect(batchDecideCalls[0]).toEqual({ ids: ['p1', 'p3'], decision: 'approve' });
    // 没被勾的那条仍在待确认里，等作者自己决定
    await waitFor(() => document.body.textContent?.includes('待确认实体 1') === true);
  });

  it('全选 + 批量批准：三条一次进同一个圣经版本', async () => {
    proposalRows = [
      { id: 'q1', refId: null, kind: 'character', name: '甲', payload: {}, status: 'pending' },
      { id: 'q2', refId: null, kind: 'character', name: '乙', payload: {}, status: 'pending' },
      { id: 'q3', refId: null, kind: 'world', name: '丙', payload: {}, status: 'pending' },
    ];
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('待确认实体 3') === true);

    await click(document.querySelector('[data-testid="entity-proposal-pick-all"]') as HTMLElement);
    await click(document.querySelector<HTMLButtonElement>(
      '[data-testid="entity-proposal-approve-selected"]',
    ) as HTMLElement);

    await waitFor(() => batchDecideCalls.length === 1);
    expect(batchDecideCalls[0]?.ids).toEqual(['q1', 'q2', 'q3']);
    await waitFor(() => document.querySelector('[data-testid="entity-proposal"]') === null);
    // 批准后给「去设定页核对」入口：批准只是写入，作者要能一眼看到写进圣经的成果
    await waitFor(() => document.querySelector('[data-testid="proposal-approved-hint"]') !== null);
    expect(document.querySelector('[data-testid="proposal-approved-hint"]')?.textContent).toContain('3 条实体写进设定圣经');
    await click(document.querySelector('[data-testid="goto-bible-check"]') as HTMLElement);
    await waitFor(() => window.location.hash === '#/bible/w1');
  });

  it('四类档案编辑并保存新版本，提示仅对后续章节生效', async () => {
    await renderApp('#/works/w1/archive');
    await waitFor(() => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '初始梗概');

    await fill(document.querySelector<HTMLTextAreaElement>('#archive-plot') as HTMLTextAreaElement, '修订后的剧情梗概');
    await click(buttonByText('人物'));
    await fill(document.querySelector<HTMLInputElement>('#char-identity-0') as HTMLInputElement, '记忆档案员');
    await click(buttonByText('文风'));
    await fill(document.querySelector<HTMLInputElement>('#style-pov') as HTMLInputElement, '第一人称');
    const before = fetchMock.mock.calls.length;
    await click(buttonByText('保存新版本'));
    await waitFor(() => document.body.textContent?.includes('仅对后续章节生效') === true);
    const saveCall = fetchMock.mock.calls.slice(before).find((call) => String(call[0]).includes('/versions'));
    expect(saveCall).toBeDefined();
    const body = JSON.parse(String(saveCall?.[1]?.body)) as {
      plot: string;
      characters: { identity: string }[];
      style: { pov: string };
    };
    expect(body.plot).toBe('修订后的剧情梗概');
    expect(body.characters[0]?.identity).toBe('记忆档案员');
    expect(body.style.pov).toBe('第一人称');
    expect(archive.version).toBe(2);
  });

  it('确认档案：徽标从「待校正」翻到「已确认」，并提示作品已进入规划中', async () => {
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.querySelector('[data-testid="archive-status"]') !== null);
    expect(document.querySelector('[data-testid="archive-status"]')?.textContent).toBe('待校正');
    expect(buttonByText('确认档案')).toBeDefined();

    await click(buttonByText('确认档案'));
    await waitFor(() => confirmCalls.length === 1);
    expect(confirmCalls[0]).toEqual({ id: 'a1', confirmed: true });
    await waitFor(() => document.querySelector('[data-testid="archive-status"]')?.textContent === '已确认');
    // 提示要说清「下一步去哪」，否则作者确认完档案还是不知道作品能动了
    await waitFor(() => document.body.textContent?.includes('规划中') === true);

    await click(buttonByText('撤回确认'));
    await waitFor(() => confirmCalls.length === 2);
    expect(confirmCalls[1]).toEqual({ id: 'a1', confirmed: false });
    await waitFor(() => document.querySelector('[data-testid="archive-status"]')?.textContent === '待校正');
  });

  it('续写与仿写是两个标签：各自只挂自己的面板；full 变体来源只读、无落地按钮', async () => {
    await renderApp('#/works/w1/archive');
    await waitFor(() => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '初始梗概');
    // 续写标签：账本 + 只读来源 + 分轮控件，且不混进仿写表单
    await click(buttonByText('续写'));
    await waitFor(() => document.querySelector('[data-testid="sequel-ledger"]') !== null);
    expect(document.querySelector('[data-testid="sequel-ledger"]')?.textContent).toContain('4');
    expect(document.querySelector('[data-testid="sequel-source-fixed"]')?.textContent).toContain('续写来源未定');
    expect(document.querySelector('[data-testid="sequel-round"]')).not.toBeNull();
    expect([...document.querySelectorAll('button')].some((node) => node.textContent?.includes('落地成正文'))).toBe(false);
    expect(document.querySelector('[data-testid="fusion-prompt"]')).toBeNull();
    // 仿写标签：只有 prompt 必填与参与集合，续写账本不在这一屏
    await click(buttonByText('仿写'));
    await waitFor(() => document.querySelector('[data-testid="fusion-prompt"]') !== null);
    expect(document.querySelector('[data-testid="fusion-participation"]')?.textContent).toContain('参考书数量');
    expect(document.querySelector('[data-testid="sequel-ledger"]')).toBeNull();
    const generate = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes('生成三份方案'));
    expect(generate).toBeDefined();
  });

  it('参考书逐本开关参与融合，超出「参考书数量」上限时显示后端原因', async () => {
    refRows = [refRow('r1', '甲书', true), refRow('r2', '乙书', false), refRow('r3', '丙书', false)];
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('初始梗概') === true);
    await click(buttonByText('参考书'));
    expect(document.body.textContent).toContain('参与融合 1/2 本');

    await click(buttonByText('未参与'));
    await waitFor(() => document.body.textContent?.includes('参与融合 2/2 本') === true);

    // 第三本再开就超上限：原因必须显示出来，不能静默失败
    await click(buttonByText('未参与'));
    await waitFor(() => document.body.textContent?.includes('已达上限 2 本') === true);
    expect(refRows.find((row) => row.id === 'r3')?.participate).toBe(false);
  });

  it('素材池挂载：库里已解析的书可挂到本作品；满员时挂载但不参与；摘除只解挂载', async () => {
    // 参与融合已满（REF_CAP=2）：从池里挂进来的书应当「挂上但不参与」，并给出原因
    refRows = [refRow('r1', '甲书', true), refRow('r2', '乙书', true)];
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('初始梗概') === true);
    await click(buttonByText('参考书'));
    await click(buttonByText('从素材池挂载'));
    await waitFor(() => document.body.textContent?.includes('池中书') === true);
    // 清单要能解释这本书的状态与体量，而不是只给一个书名
    expect(document.body.textContent).toContain('123,456 字');
    expect(document.body.textContent).toContain('42 章');

    const before = fetchMock.mock.calls.length;
    await click(buttonByLabel('挂载 池中书 到本作品'));
    await waitFor(() => refRows.some((row) => row.id === 'r11') === true);
    const attachCall = fetchMock.mock.calls
      .slice(before)
      .find((call) => String(call[0]).includes('/refs/attach'));
    expect(JSON.parse(String(attachCall?.[1]?.body)) as unknown).toEqual({ ref_id: 'r11' });
    // 挂上后进入本作品参考书列表，且没有挤掉原本参与的两本
    expect(document.body.textContent).toContain('参与融合 2/2 本');
    expect(refRows.find((row) => row.id === 'r11')?.participate).toBe(false);

    // 摘除：只解挂载，书仍留在素材池里（可以再挂回来）
    await click(buttonByLabel('从本作品摘除 池中书'));
    await waitFor(() => refRows.some((row) => row.id === 'r11') === false);
    expect(libraryRows.some((row) => row.id === 'r11')).toBe(true);
    const detachCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes('/refs/r11/detach'),
    );
    expect(detachCall).toBeDefined();
  });

  it('挂满 10 本时给出可执行提示，而不是静默失败', async () => {
    refRows = Array.from({ length: 10 }, (_, i) =>
      refRow(`r${String(i + 1)}`, `书${String(i + 1)}`, i < 2),
    );
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('初始梗概') === true);
    await click(buttonByText('参考书'));
    await click(buttonByText('从素材池挂载'));
    await waitFor(() => document.body.textContent?.includes('本作品已挂满 10 本') === true);
    expect(buttonByLabel('挂载 池中书 到本作品').disabled).toBe(true);
  });

  it('档案按书分档：每本各一份档案，切书后编辑区换成那本书的档案', async () => {
    refRows = [refRow('r1', '甲书', true), refRow('r2', '乙书', true)];
    archivesByRef = {
      r1: { ...archive, id: 'a-r1', refId: 'r1', plotSummary: '甲书的梗概' },
      r2: { ...archive, id: 'a-r2', refId: 'r2', plotSummary: '乙书的梗概' },
    };
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('初始梗概') === true);
    // 默认展示「最新一份」，两本书的档案各占一个切换位
    expect(document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value).toBe('初始梗概');
    await waitFor(() => chipByText('甲书 v1') !== null);

    await click(chipByText('乙书 v1'));
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '乙书的梗概',
    );
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('ref_id=r2'))).toBe(true);

    await click(chipByText('甲书 v1'));
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '甲书的梗概',
    );
  });

  it('从本书章节抽档案：请求 source=own，抽完自动切到最新一份', async () => {
    refRows = [refRow('r1', '甲书', true), refRow('r2', '乙书', true)];
    archivesByRef = {
      r1: { ...archive, id: 'a-r1', refId: 'r1', plotSummary: '甲书的梗概' },
      r2: { ...archive, id: 'a-r2', refId: 'r2', plotSummary: '乙书的梗概' },
    };
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('初始梗概') === true);
    await click(chipByText('甲书 v1'));
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '甲书的梗概',
    );

    await click(buttonByText('从本书章节抽取'));
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '自有稿件的梗概',
    );
    const post = fetchMock.mock.calls.find(
      (call) => call[1]?.method === 'POST' && String(call[0]).endsWith('/works/w1/archives'),
    );
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ source: 'own' });
  });

  it('自有稿件档案可按来源切回，不被参考书最新版遮住', async () => {
    refRows = [refRow('r1', '甲书', true), refRow('r2', '乙书', true)];
    archivesByRef = {
      r1: { ...archive, id: 'a-r1', refId: 'r1', plotSummary: '甲书的梗概' },
      r2: { ...archive, id: 'a-r2', refId: 'r2', plotSummary: '乙书的梗概' },
    };
    ownArchive = {
      ...archive,
      id: 'a-own',
      refId: null,
      sourceKind: 'own_manuscript',
      plotSummary: '自有梗概',
    };
    await renderApp('#/works/w1/archive');
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '初始梗概',
    );
    await waitFor(() =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].some((button) =>
        (button.textContent ?? '').includes('自有稿件 v1'),
      ),
    );

    await click(chipByText('自有稿件 v1'));
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '自有梗概',
    );
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('source=own'))).toBe(true);

    await click(chipByText('最新一份'));
    await waitFor(
      () => (document.querySelector<HTMLTextAreaElement>('#archive-plot')?.value ?? '') === '初始梗概',
    );
  });

  it('断点续跑：显示剩余章数，请求带 resume_run_id', async () => {
    await renderApp('#/works/w1/archive');
    await waitFor(() =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].some((button) =>
        (button.textContent ?? '').includes('继续抽取剩余 2 章'),
      ),
    );
    await click(buttonByText('继续抽取剩余 2 章'));
    await waitFor(() =>
      fetchMock.mock.calls.some(
        (call) => call[1]?.method === 'POST' && String(call[0]).endsWith('/works/w1/archives'),
      ),
    );
    const post = fetchMock.mock.calls.find(
      (call) => call[1]?.method === 'POST' && String(call[0]).endsWith('/works/w1/archives'),
    );
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ resume_run_id: 'run-1' });
  });

  it('抽取进度逐轮上屏：跑完收口、不谎报失败；真失败才报错码', async () => {
    archiveTaskQueue = [
      { id: 't-archive', status: 'running', doneUnits: 0, totalUnits: 3, currentUnit: 'ch1', errorCode: null },
      { id: 't-archive', status: 'running', doneUnits: 1, totalUnits: 3, currentUnit: 'ch2', errorCode: null },
      { id: 't-archive', status: 'completed', doneUnits: 3, totalUnits: 3, currentUnit: '', errorCode: null },
    ];
    await renderApp('#/works/w1/archive');
    await waitFor(() => document.body.textContent?.includes('初始梗概') === true);
    await click(buttonByText('从参考书抽取'));
    // 游标推进各帧：每轮 1500ms 的真实轮询时序在全量套件下不可靠，状态由测试控制
    await waitFor(
      () => (document.querySelector('[data-testid="archive-extract-progress"]')?.textContent ?? '').includes('正在 ch1') === true,
      10_000,
    );
    advanceArchiveTask();
    await waitFor(() => (document.querySelector('[data-testid="archive-extract-progress"]')?.textContent ?? '').includes('1/3') === true, 10_000);
    advanceArchiveTask();
    // 跑完：进度行收掉、页面不出现「档案抽取失败」的谎报
    await waitFor(() => document.querySelector('[data-testid="archive-extract-progress"]') === null, 20_000);
    expect(document.body.textContent).not.toContain('档案抽取失败');
    expect(document.body.textContent).toContain('档案已抽取');

    // 真失败才报错：错误码原样摆到页面上
    archiveTaskCursor = 0;
    archiveTaskQueue = [
      { id: 't-archive', status: 'running', doneUnits: 0, totalUnits: 2, currentUnit: 'ch1', errorCode: null },
      { id: 't-archive', status: 'failed', doneUnits: 0, totalUnits: 2, currentUnit: '', errorCode: 'E_UPSTREAM' },
    ];
    await click(buttonByText('从参考书抽取'));
    await waitFor(
      () => (document.querySelector('[data-testid="archive-extract-progress"]')?.textContent ?? '').includes('正在 ch1') === true,
      10_000,
    );
    advanceArchiveTask();
    await waitFor(() => (document.body.textContent ?? '').includes('E_UPSTREAM') === true, 10000);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('E_UPSTREAM');
  }, 40000);

  it('L2 章纲表：草稿时行不可点；确认后行点击带章号进工作台，「下一步」条随时指出卡点', async () => {
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.querySelector('[data-testid="l2-chapter-table"]') !== null);
    const row = document.querySelector<HTMLTableRowElement>('[data-testid="l2-chapter-row"]') as HTMLTableRowElement;
    // L2 还是草稿：行点击不跳（门禁未解除），下一步条指「确认 L2 章纲」
    await click(row);
    expect(window.location.hash).toBe('#/works/w1/outline');
    expect(document.querySelector('[data-testid="outline-next-step"]')?.textContent).toContain('确认 L2 章纲');

    await click(buttonByText('确认 L2'));
    await waitFor(() =>
      (document.querySelector('[data-testid="outline-next-step"]')?.textContent ?? '').includes('进入工作台写作') === true,
    );
    // 确认后行可点：带上章号直接落到工作台那一章
    await click(row);
    await waitFor(() => window.location.hash === '#/works/w1/workspace/1');
  });

  it('L0 十字段必填；改上级使 L2 失效；L2 确认前不可进入创作', async () => {
    await renderApp('#/works/w1/outline');
    await waitFor(() => document.querySelector<HTMLInputElement>('#l0-theme') !== null);
    const enter = buttonByText('进入工作台');
    expect(enter.disabled).toBe(true);

    await fill(document.querySelector<HTMLInputElement>('#l0-theme') as HTMLInputElement, '');
    const patchBefore = fetchMock.mock.calls.filter((call) => call[1]?.method === 'PATCH').length;
    await click(buttonByText('保存 L0'));
    await waitFor(() => document.body.textContent?.includes('L0 十字段不完整') === true);
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === 'PATCH').length).toBe(patchBefore);

    await fill(document.querySelector<HTMLInputElement>('#l0-theme') as HTMLInputElement, '记忆与身份（修订）');
    await click(buttonByText('确认 L2'));
    await waitFor(() => buttonByText('进入工作台').disabled === false);
    expect(buttonByText('进入工作台').disabled).toBe(false);

    await fill(document.querySelector<HTMLInputElement>('#l0-theme') as HTMLInputElement, '记忆与身份（二次修订）');
    await click(buttonByText('保存 L0'));
    await waitFor(() => document.body.textContent?.includes('L1/L2 已失效') === true);
    expect(buttonByText('进入工作台').disabled).toBe(true);
    expect(outlines.find((item) => item.level === 'L2')?.status).toBe('invalidated');
  });
});
