// @vitest-environment jsdom
/**
 * 续写面板与仿写面板（批次 F + 续作增量）。
 *
 * 只 mock fetch、不 mock api 模块（与现有 UI 测试同口径），钉这些"界面说错话"的事：
 * ① 续写必须把「从第几章接着写」「还有多少章没梗概」「本轮处理几章」说清楚——作者要敢分轮跑；
 * ② 待确认线索的数量与"确认前不进大纲"必须在界面上看得到，否则作者以为已经生效；
 * ③ 上一轮的真实结果（lastRun）：任务绿了也可能有部分失败，失败章/失败批/窗口满都要摆出来；
 * ④ 仿写勾选 3 本而实际参与 2 本时，被截掉的书名要出现在面板里（不能只显示"3 本"）；
 * ⑤ 三案卡片各自显示角色分配与权重；采用前过确认条，过期批次不能采用、可按原 prompt 重发。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FusionPlansPanel } from './FusionPlansPanel';
import { SequelPanel } from './SequelPanel';
import type { FusionPlanBatchView, FusionPlansView, RefItem, SequelProgressView, StyleDashboardView } from '../api/client';

let root: Root | null = null;
let container: HTMLElement;

const now = new Date().toISOString();
/** 面板改名要用 `row_version`（乐观锁），所以这本作品的当前态也放进可断言的夹具里。 */
let work = {
  id: 'w1',
  title: '夜航船',
  genre: '悬疑',
  status: 'writing',
  targetLength: null,
  wordCount: 120000,
  chapterCount: 46,
  rowVersion: 4,
  createdAt: now,
  updatedAt: now,
};
const refs: RefItem[] = [
  {
    id: 'r1',
    title: '夜航船',
    format: 'txt',
    sizeBytes: 100,
    wordCount: 120000,
    chapterCount: 46,
    excludedChapters: 1,
    status: 'ready',
    errorCode: null,
    createdAt: now,
    participate: true,
  },
  {
    id: 'r2',
    title: '还没解析完的书',
    format: 'txt',
    sizeBytes: 100,
    wordCount: 0,
    chapterCount: 0,
    excludedChapters: 0,
    status: 'parsing',
    errorCode: null,
    createdAt: now,
    participate: true,
  },
];

let progress: SequelProgressView = {
  originKind: 'sequel',
  source: {
    kind: 'ref',
    refId: 'r1',
    importId: null,
    sourceTitle: '夜航船',
    chapterCount: 46,
    maxChapterNo: 46,
    totalWords: 120000,
    materializedAt: now,
  },
  chapterCount: 46,
  maxChapterNo: 46,
  nextChapterNo: 47,
  analyzedThroughChapterNo: 20,
  summarizedChapters: 26,
  pendingSummaryChapters: 20,
  recap: {
    summary: '沈砚在渡口接手一封无落款的信。',
    facts: [{ chapterNo: 1, event: '信上没有落款' }],
    characters: [{ name: '沈砚', role: '主角', state: '决定隐瞒，仍留在渡口', lastChapterNo: 20 }],
    openQuestions: ['写信人是谁'],
    throughChapterNo: 20,
  },
  threads: { total: 5, pending: 3 },
  lastRun: null,
};

function fusionPlan(ordinal: number, orientation: 'style' | 'structure' | 'world'): FusionPlanBatchView['plans'][number] {
  return {
    ordinal,
    orientation,
    name: `${orientation} 方案`,
    oneLiner: `借《夜航船》的${orientation === 'style' ? '声线' : orientation === 'structure' ? '骨架' : '规则'}`,
    roles: [
      { refId: 'r1', refTitle: '夜航船', role: orientation === 'style' ? 'style' : 'structure', weight: 90 },
      { refId: 'r2', refTitle: '还没解析完的书', role: 'world', weight: 40 },
    ],
    keep: ['三卷式递进揭露'],
    avoid: ['原书船名'],
    transplant: { genre: '都市', worldRules: ['记忆可交易'], characterFunctions: ['引路人'] },
    readerPromise: '前三章一个非答不可的问题',
    differentiators: ['把航运换成数据'],
    recommendedStrength: orientation === 'style' ? 'light' : 'medium',
    riskNotes: ['容易滑成模仿腔'],
  };
}

/** 每个用例前完整重置：`latest: null` 的污染用例不能把后续用例带崩。 */
function makeFusionView(): FusionPlansView {
  return {
    latest: {
      id: 'p1',
      workId: 'w1',
      prompt: '写现代都市',
      source: {},
      plans: [fusionPlan(1, 'style'), fusionPlan(2, 'structure'), fusionPlan(3, 'world')],
      status: 'proposed',
      selectedOrdinal: null,
      taskId: null,
      adoptedAt: null,
      createdAt: now,
      updatedAt: now,
    },
    adopted: null,
    effectiveRefIds: ['r1'],
    excluded: [
      { refId: 'r2', title: '还没解析完的书', reason: 'not_ready', hint: '尚未解析完成，先解析后才能参与融合' },
    ],
    refCount: 3,
    imitationStrength: 'medium',
    attachedCount: 2,
  };
}

let fusionView: FusionPlansView = makeFusionView();

/** 文风仪表盘聚合态（P0-1/P0-2/P1-5）：默认无冲突，单独用例里改成冲突+兜底态。 */
let dashboardView: StyleDashboardView = {
  stylePreset: null,
  imitationStrength: 'medium',
  referencePlanning: 'auto',
  fusionPlan: null,
  styleConflicts: [],
};

const calls: { method: string; path: string; body: unknown }[] = [];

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
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  calls.push({ method, path, body });

  if (method === 'GET' && path === '/works/w1/refs') return json({ items: refs });
  if (method === 'GET' && path === '/works/w1/sequel') return json(progress);
  if (method === 'POST' && /^\/works\/w1\/refs\/[^/]+\/materialize-manuscript$/u.test(path)) {
    const refId = path.split('/')[4] ?? 'r1';
    return json(
      {
        workId: 'w1',
        refId,
        sourceTitle: '夜航船',
        created: 46,
        skipped: 0,
        emptyChapters: 0,
        maxChapterNo: 46,
        totalWords: 120000,
        consistency: { taskId: 't9', issues: 2 },
        requiresOwnArchive: true,
        sourceStoppedParticipating: true,
      },
      201,
    );
  }
  if (method === 'POST' && path === '/works/w1/sequel/analyze') {
    return json(
      {
        taskId: 't1',
        pendingChapters: 20,
        chapterCount: 46,
        nextChapterNo: 47,
        analyzedThroughChapterNo: 20,
        summaryBudget: 20,
      },
      202,
    );
  }
  if (method === 'GET' && path === '/works/w1/fusion-plans') return json(fusionView);
  if (method === 'GET' && path === '/works/w1/style-dashboard') return json(dashboardView);
  if (method === 'POST' && path === '/works/w1/fusion-plans') {
    return json({ planId: 'p1', taskId: 't2', effectiveRefIds: ['r1'], excluded: fusionView.excluded }, 202);
  }
  if (method === 'POST' && path === '/fusion-plans/p1/adopt') {
    const ordinal = Number((body as { ordinal?: number }).ordinal ?? 1);
    fusionView = {
      ...fusionView,
      imitationStrength: 'light',
      adopted: { ...(fusionView.latest as FusionPlanBatchView), status: 'adopted', selectedOrdinal: ordinal, adoptedAt: now },
      latest: { ...(fusionView.latest as FusionPlanBatchView), status: 'adopted', selectedOrdinal: ordinal, adoptedAt: now },
    };
    return json(
      {
        plan: { ...(fusionView.latest as FusionPlanBatchView) },
        previousPlanId: null,
        settings: { workId: 'w1', refCount: 3, imitationStrength: 'light', autonomyMode: 'auto_after_outline', autoRevise: true, embeddingMode: 'remote', fusionPlanId: 'p1', updatedAt: now },
      },
      201,
    );
  }
  if (method === 'GET' && path === '/works/w1') return json(work);
  if (method === 'PATCH' && path === '/works/w1') {
    if (body.row_version !== work.rowVersion) {
      return new Response(
        JSON.stringify({ code: 'E_STATE_CONFLICT', data: null, message: '作品已被别处修改，请重新打开这一页' }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    }
    work = { ...work, title: String(body.title ?? work.title), rowVersion: work.rowVersion + 1 };
    return json(work);
  }
  if (method === 'GET' && /^\/tasks\/t\d+$/u.test(path)) {
    return json({
      task: { id: path.slice(7), type: 'sequel_analyze', status: 'completed', doneUnits: 1, totalUnits: 1, errorCode: null },
      steps: [],
    });
  }
  return json({});
});

// 不套 AppProviders：useToast 在没有 Provider 时回落到空实现，
// 面板的提示文案（toast）不是这里的被测对象，被测的是面板自身的读数。
function mount(element: React.ReactElement): void {
  root = createRoot(container);
  act(() => {
    root?.render(element);
  });
}

function flush(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  calls.length = 0;
  work = { ...work, title: '夜航船', rowVersion: 4 };
  container = document.createElement('div');
  document.body.appendChild(container);
  progress = { ...progress, threads: { total: 5, pending: 3 }, pendingSummaryChapters: 20, lastRun: null };
  fusionView = makeFusionView();
  dashboardView = {
    stylePreset: null,
    imitationStrength: 'medium',
    referencePlanning: 'auto',
    fusionPlan: null,
    styleConflicts: [],
  };
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

describe('① 续写面板', () => {
  it('说清「从第 47 章开始」「还有 20 章没梗概」「3 条线索待确认」', async () => {
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    const host = container.querySelector<HTMLElement>('[data-testid="sequel-state"]');
    expect(host?.textContent).toContain('46 章');
    expect(container.querySelector('[data-testid="sequel-next"]')?.textContent).toBe('47');
    expect(container.querySelector('[data-testid="sequel-summaries"]')?.textContent).toContain('还有 20 章待补');
    expect(container.querySelector('[data-testid="sequel-threads"]')?.textContent).toContain('待你确认 3 条');
    // 人物此刻状态必须显示：续写写偏了就是这里对不上
    expect(container.querySelector('[data-testid="sequel-recap"]')?.textContent).toContain('决定隐瞒');
    // 只有已解析完的书能当来源
    const options = [...container.querySelectorAll('option')].map((node) => node.textContent ?? '');
    expect(options.some((text) => text.includes('夜航船'))).toBe(true);
    expect(options.some((text) => text.includes('还没解析完的书'))).toBe(false);
  });

  it('落地按钮调 materialize 并把结果与下一章号说出来', async () => {
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    const button = [...container.querySelectorAll('button')].find((node) => node.textContent?.includes('落地成正文'));
    await act(async () => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(calls.some((call) => call.path === '/works/w1/refs/r1/materialize-manuscript')).toBe(true);
    expect(container.querySelector('[data-testid="sequel-notice"]')?.textContent).toContain('新增 46 章');
    expect(container.querySelector('[data-testid="sequel-notice"]')?.textContent).toContain('第 47 章开始');
    // 源书退出检索段这件事要写出来，否则作者看它在参考书里「不参与」会以为是坏了
    expect(container.querySelector('[data-testid="sequel-notice"]')?.textContent).toContain(
      '已从本作品的参考书注入里退出',
    );
  });

  it('向导第 1 步挑中但没挂载的源书也能落地：下拉里标明「仅作正文来源」', async () => {
    mount(
      <SequelPanel
        workId="w1"
        refs={[]}
        preselected={{ refId: 'r9', title: '夜航船', chapterCount: 46, wordCount: 120000 }}
      />,
    );
    await flush();
    await flush();
    const options = [...container.querySelectorAll<HTMLOptionElement>('[data-testid="sequel-source-select"] option')];
    expect(options).toHaveLength(1);
    expect(options[0]?.value).toBe('r9');
    expect(options[0]?.textContent).toContain('仅作正文来源');

    const button = [...container.querySelectorAll('button')].find((node) => node.textContent?.includes('落地成正文'));
    await act(async () => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(calls.some((call) => call.path === '/works/w1/refs/r9/materialize-manuscript')).toBe(true);
  });

  it('分析按钮起任务；分轮默认 40 但本轮只处理待补数；待补为 0 时文案变成「分析前情与线索」', async () => {
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    const analyze = [...container.querySelectorAll('button')].find((node) => node.textContent?.includes('开始本轮分析'));
    expect(analyze).toBeDefined();
    // 分轮控件：默认值 40，max 是待补章数；「本轮将处理」实时取 min(输入, 待补)
    expect(container.querySelector<HTMLInputElement>('[id="sequel-budget"]')?.value).toBe('40');
    expect(container.querySelector('[data-testid="sequel-round"]')?.textContent).toContain('本轮将处理 20 章');
    await act(async () => {
      analyze?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const analyzeCall = calls.find((call) => call.path === '/works/w1/sequel/analyze');
    expect(analyzeCall).toBeDefined();
    expect((analyzeCall?.body as Record<string, unknown>).summaryBudget).toBe(20);

    progress = { ...progress, pendingSummaryChapters: 0, summarizedChapters: 46 };
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    expect([...container.querySelectorAll('button')].some((node) => node.textContent?.includes('分析前情与线索'))).toBe(true);
  });

  it('落地后书名跟着源书走：当前那种标出来，点另一种只发改名请求', async () => {
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    await flush();
    expect(container.querySelector('[data-testid="sequel-title-row"]')?.textContent).toContain('书名现在是《夜航船》');
    const origin = container.querySelector<HTMLButtonElement>('[data-testid="sequel-title-origin"]') as HTMLButtonElement;
    const suffixed = container.querySelector<HTMLButtonElement>(
      '[data-testid="sequel-title-originSuffix"]',
    ) as HTMLButtonElement;
    // 现在就叫原名：那颗禁用并写明「当前」，不留一个点了没反应的按钮
    expect(origin.disabled).toBe(true);
    expect(origin.textContent).toContain('当前');
    expect(suffixed.textContent).toContain('夜航船 · 续写');

    await act(async () => {
      suffixed.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.path).toBe('/works/w1');
    // 只发改书名与乐观锁版本号，正文与大纲不在这一次请求里
    expect(patch?.body).toEqual({ title: '夜航船 · 续写', row_version: 4 });
    expect(container.querySelector('[data-testid="sequel-title-row"]')?.textContent).toContain('书名现在是《夜航船 · 续写》');
  });

  it('改名撞乐观锁时说清楚「没改成」，不假装成功', async () => {
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    await flush();
    // 别的窗口先改过一次：界面手里那个 row_version 已经过期
    work = { ...work, rowVersion: 9 };
    const suffixed = container.querySelector<HTMLButtonElement>(
      '[data-testid="sequel-title-originSuffix"]',
    ) as HTMLButtonElement;
    await act(async () => {
      suffixed.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="sequel-error"]')?.textContent).toContain('改名没生效');
    expect(container.querySelector('[data-testid="sequel-title-row"]')?.textContent).toContain('书名现在是《夜航船》');
  });

  it('上一轮部分失败要摆出来：哪几章梗概失败、哪几批账本失败、窗口是否用满', async () => {
    progress = {
      ...progress,
      lastRun: {
        taskId: 't9',
        status: 'completed',
        errorCode: null,
        result: {
          summarized: 38,
          summaryFailed: 2,
          summaryFailures: [
            { chapterNo: 7, code: 'E_MODEL_TIMEOUT' },
            { chapterNo: 9, code: '模型返回空梗概' },
          ],
          recapBatches: 3,
          recapFailedBatches: 1,
          threadsBatches: 2,
          threadsFailedBatches: 0,
          ledgerWindowFull: true,
        },
      },
    };
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    await flush();
    const host = container.querySelector('[data-testid="sequel-lastrun"]');
    expect(host?.textContent).toContain('任务完成，但有 2 章梗概失败');
    expect(host?.textContent).toContain('第 7 章 · E_MODEL_TIMEOUT');
    expect(host?.textContent).toContain('第 9 章 · 模型返回空梗概');
    // 批次失败计数：任务绿了不等于账本落库了
    expect(host?.textContent).toContain('前情 1/3');
    expect(host?.textContent).toContain('线索 0/2');
    expect(host?.textContent).toContain('一轮只吃一段章数');
  });

  it('逐章失败超过 5 条：前 5 条直陈，剩余折叠为「……等 M 章」', async () => {
    progress = {
      ...progress,
      lastRun: {
        taskId: 't9',
        status: 'completed',
        errorCode: null,
        result: {
          summaryFailed: 7,
          summaryFailures: [
            { chapterNo: 3, code: 'E_MODEL_TIMEOUT' },
            { chapterNo: 5, code: 'E_MODEL_TIMEOUT' },
            { chapterNo: 7, code: 'E_MODEL_TIMEOUT' },
            { chapterNo: 9, code: 'E_MODEL_TIMEOUT' },
            { chapterNo: 11, code: 'E_MODEL_TIMEOUT' },
            { chapterNo: 13, code: '空梗概' },
            { chapterNo: 15, code: '空梗概' },
          ],
        },
      },
    };
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    await flush();
    const host = container.querySelector('[data-testid="sequel-lastrun"]');
    expect(host?.textContent).toContain('第 3 章 · E_MODEL_TIMEOUT');
    expect(host?.textContent).toContain('第 11 章 · E_MODEL_TIMEOUT');
    expect(host?.textContent).toContain('……等 2 章');
    // 折叠部分展开后能看到全部失败章（textContent 断言 DOM 内容存在）
    const details = host?.querySelector('details');
    expect(details?.querySelector('summary')?.textContent).toContain('……等 2 章');
    expect(details?.textContent).toContain('第 15 章 · 空梗概');
  });

  it('上一轮全成功：green 徽标说清账本推进到哪、新增几条线索，不再吓人', async () => {
    progress = {
      ...progress,
      lastRun: {
        taskId: 't9',
        status: 'completed',
        errorCode: null,
        result: {
          summarized: 20,
          recapBatches: 1,
          recapFailedBatches: 0,
          threadsBatches: 2,
          threadsFailedBatches: 0,
          recapThroughChapterNo: 20,
          threadsCreated: 4,
        },
      },
    };
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    await flush();
    const host = container.querySelector('[data-testid="sequel-lastrun"]');
    expect(host?.textContent).toContain('上一轮全部成功（账本推进到第 20 章）');
    expect(host?.textContent).toContain('新增线索 4 条');
    expect(host?.textContent).not.toContain('失败');
  });

  it('账本窗口用满是独立提示行：不是失败，但作者得知道最早的账已滚出窗口', async () => {
    progress = {
      ...progress,
      lastRun: {
        taskId: 't9',
        status: 'completed',
        errorCode: null,
        result: { summarized: 20, recapThroughChapterNo: 40, ledgerWindowFull: true },
      },
    };
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    await flush();
    const host = container.querySelector('[data-testid="sequel-lastrun"]');
    expect(host?.textContent).toContain('上一轮全部成功');
    expect(host?.textContent).toContain('账本窗口已满');
    expect(host?.textContent).toContain('翻旧账请用设定页时间线');
  });

  it('点分析时提示的是「本轮上限」而不是全部待办；落地后给自有档案入口', async () => {
    mount(<SequelPanel workId="w1" refs={refs} />);
    await flush();
    await flush();
    const analyze = [...container.querySelectorAll('button')].find((node) => node.textContent?.includes('开始本轮分析'));
    await act(async () => {
      analyze?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('[data-testid="sequel-notice"]')?.textContent).toContain('本轮最多处理 20 章梗概');
    // 续写作品的文风基准要取自本作品：落地之后必须给得到档案页的入口
    const own = container.querySelector('[data-testid="sequel-own-archive"]');
    expect(own?.textContent).toContain('本作品');
    expect(own?.querySelector('button')?.textContent).toContain('去档案页抽自有档案');
  });

  it('三案部分失败时点名哪一案没出来，采用按钮用同一套强度文案', async () => {
    fusionView = {
      ...fusionView,
      latest: {
        ...(fusionView.latest as FusionPlanBatchView),
        source: { failures: ['文风锚定：漏了 1 本书没分配角色'] },
      },
    };
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    await flush();
    expect(container.querySelector('[data-testid="fusion-failures"]')?.textContent).toContain(
      '文风锚定：漏了 1 本书没分配角色',
    );
    const adopt = container.querySelector('[data-testid="fusion-adopt-1"]');
    expect(adopt?.textContent).toContain('建议轻档');
  });
});

describe('② 仿写面板', () => {
  it('三案卡片各列角色与权重，参与集合与截断原因都摊开', async () => {
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    expect(container.querySelectorAll('[data-testid^="fusion-plan-"]').length).toBe(3);
    expect(container.querySelector('[data-testid="fusion-roles-1"]')?.textContent).toContain('文风');
    expect(container.querySelector('[data-testid="fusion-roles-1"]')?.textContent).toContain('权重 90');
    expect(container.querySelector('[data-testid="fusion-avoid-1"]')?.textContent).toContain('原书船名');
    // 勾了 2 本、实际参与 1 本：必须点名没参与的那本
    expect(container.querySelector('[data-testid="fusion-participation"]')?.textContent).toContain('实际参与 1 本');
    const excluded = container.querySelector('[data-testid="fusion-excluded"]')?.textContent ?? '';
    expect(excluded).toContain('还没解析完的书');
    expect(excluded).toContain('尚未解析完成');
  });

  it('空提示词时生成按钮禁用并给可执行提示，不发请求', async () => {
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    const generate = [...container.querySelectorAll('button')].find((node) => node.textContent?.includes('生成三份方案')) as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    expect(container.querySelector('[data-testid="fusion-hint"]')?.textContent).toContain('先写一句');
    await act(async () => {
      generate.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(calls.some((call) => call.path === '/works/w1/fusion-plans' && call.method === 'POST')).toBe(false);
  });

  it('采用前先过确认条：写明强度怎么改，确认后才发一次 adopt', async () => {
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    const adopt = container.querySelector<HTMLButtonElement>('[data-testid="fusion-adopt-1"]');
    await act(async () => {
      adopt?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    // 确认条：说清「建议轻档、当前中档」，且确认前不发请求
    const confirm = container.querySelector('[data-testid="fusion-confirm"]');
    expect(confirm?.textContent).toContain('仿写强度');
    expect(confirm?.textContent).toContain('轻');
    expect(confirm?.textContent).toContain('当前「中」');
    expect(calls.some((call) => call.path === '/fusion-plans/p1/adopt')).toBe(false);

    const yes = container.querySelector<HTMLButtonElement>('[data-testid="fusion-confirm-yes"]');
    await act(async () => {
      yes?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const adoptCalls = calls.filter((call) => call.path === '/fusion-plans/p1/adopt');
    expect(adoptCalls).toHaveLength(1);
    expect(adoptCalls[0]?.body).toEqual({ ordinal: 1 });
    const after = container.querySelector<HTMLButtonElement>('[data-testid="fusion-adopt-1"]');
    expect(after?.textContent).toContain('已采用');
    expect(after?.disabled).toBe(true);
  });

  it('取消确认条不发请求；adopt 后生效中旗标显示强度与时间', async () => {
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="fusion-adopt-1"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="fusion-confirm-no"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();
    expect(calls.some((call) => call.path === '/fusion-plans/p1/adopt')).toBe(false);
    expect(container.querySelector('[data-testid="fusion-confirm"]')).toBeNull();

    // 直接走一次采用，验证生效中旗标
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="fusion-adopt-1"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="fusion-confirm-yes"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();
    const flag = container.querySelector('[data-testid="fusion-adopted"]');
    expect(flag?.textContent).toContain('生效中');
    expect(flag?.textContent).toContain('仿写强度');
    expect(flag?.textContent).toContain('样本 2 段');
  });

  it('方案批次过期：点名「参考书集合已变化」，重新生成按原 prompt 重发', async () => {
    fusionView = {
      ...fusionView,
      latest: { ...(fusionView.latest as FusionPlanBatchView), status: 'expired' },
    };
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    const banner = container.querySelector('[data-testid="fusion-expired"]');
    expect(banner?.textContent).toContain('方案已过期（参考书集合已变化）');
    // 过期批次不能再采用
    expect(container.querySelector<HTMLButtonElement>('[data-testid="fusion-adopt-1"]')?.disabled).toBe(true);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="fusion-regenerate"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();
    const post = calls.find((call) => call.path === '/works/w1/fusion-plans' && call.method === 'POST');
    expect(post).toBeDefined();
    expect((post?.body as Record<string, unknown>).prompt).toBe('写现代都市');
  });

  it('还没有方案批次时给下一步指引，而不是空白卡片', async () => {
    fusionView = { ...fusionView, latest: null, plans: [] as never } as FusionPlansView;
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    expect(container.querySelector('[data-testid="fusion-empty"]')?.textContent).toContain('写清想法');
  });

  it('P0-2/P0-1/P1-5：仿写面板露出当前风格卡，并把冲突与 avoid 兜底告警摆在眼前', async () => {
    dashboardView = {
      stylePreset: { id: 'fanqie', name: '番茄短句流（快节奏网文）', overriddenSlots: ['sentence', 'dialogue', 'figures'] },
      imitationStrength: 'heavy',
      referencePlanning: 'auto',
      fusionPlan: {
        orientation: 'style',
        hasStyleRole: true,
        styleAnchorTitle: '夜航船',
        avoidCollapsed: true,
        avoidedRefTitles: ['夜航船'],
      },
      styleConflicts: [
        {
          presetId: 'fanqie',
          presetName: '番茄短句流（快节奏网文）',
          dimensions: ['sentence', 'dialogue', 'figures'],
          message: '风格卡与融合方案在句长/对话/比喻上双重约束，建议只保留其一。',
        },
      ],
    };
    mount(<FusionPlansPanel workId="w1" />);
    await flush();
    await flush();
    const summary = container.querySelector('[data-testid="style-dashboard-summary"]');
    expect(summary?.textContent).toContain('番茄短句流');
    expect(summary?.textContent).toContain('创作参数设置');
    expect(container.querySelector('[data-testid="style-dashboard-conflict"]')?.textContent).toContain('双重约束');
    expect(container.querySelector('[data-testid="style-dashboard-avoid"]')?.textContent).toContain('方案实际没有生效');
  });
});
