// @vitest-environment jsdom
/**
 * S2-UI-01 统计页：固定数据集逐项断言 7 项指标、按角色/模型、缓存节省与筛选参数。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';

let root: Root | null = null;
let container: HTMLElement;
const requested: string[] = [];

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, data, message: '' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const STATS = {
  range: { from: null, to: null, volumeNo: null },
  content: {
    chapterCount: 12,
    wordCount: 123456,
    aiCharCount: 100000,
    humanEditChars: 23456,
    humanEditRatio: 0.19,
  },
  duration: { generations: 12, avgDurationMs: 36000 },
  style: {
    clicheDensityAvg: 1.25,
    trend: [
      { chapterNo: 1, charCount: 1000, negativeHits: 1, clicheDensity: 1.0, createdAt: '2026-10-01T00:00:00.000Z' },
      { chapterNo: 2, charCount: 1000, negativeHits: 1.5, clicheDensity: 1.5, createdAt: '2026-10-02T00:00:00.000Z' },
    ],
  },
  byVolume: [
    { volumeNo: 1, chapterCount: 6, wordCount: 60000 },
    { volumeNo: 2, chapterCount: 6, wordCount: 63456 },
  ],
  usage: {
    totals: {
      tokensIn: 50000,
      tokensOut: 20000,
      cacheHitTokens: 8000,
      cacheMissTokens: 42000,
      costMicro: '360000',
      calls: 18,
    },
    byRole: [
      { role: 'memory', tokensIn: 5000, tokensOut: 2000, cacheHitTokens: 2000, cacheMissTokens: 3000, costMicro: '40000', calls: 5 },
      { role: 'writer', tokensIn: 40000, tokensOut: 16000, cacheHitTokens: 6000, cacheMissTokens: 34000, costMicro: '300000', calls: 10 },
      { role: 'auditor', tokensIn: 5000, tokensOut: 2000, cacheHitTokens: 0, cacheMissTokens: 5000, costMicro: '20000', calls: 3 },
    ],
    byModel: [
      { modelId: 'm1', modelName: 'writer-fast', tokensIn: 40000, tokensOut: 16000, cacheHitTokens: 6000, cacheMissTokens: 34000, costMicro: '300000', calls: 10 },
    ],
    budget: {
      hasBudget: true,
      limitMicro: '5000000',
      usedMicro: '360000',
      pct: 0.072,
      level: 'ok',
      action: 'warn',
      blockNew: false,
      alert80Sent: false,
      alert100Sent: false,
    },
    cacheSavingsMicro: '12000',
  },
};

const PROCESS = {
  daily: [
    { date: '2026-10-21', words: 2000 },
    { date: '2026-10-22', words: 2200 },
    { date: '2026-10-23', words: 2100 },
    { date: '2026-10-24', words: 2300 },
  ],
  hours: Array.from({ length: 24 }, (_, hour) => ({ hour, words: hour === 21 ? 3000 : 0 })),
  chapters: [
    {
      chapterNo: 1,
      title: '雨停之后',
      wordCount: 3000,
      status: 'adopted',
      generations: 1,
      versions: 2,
      firstAt: '2026-10-21T10:00:00.000Z',
      lastAt: '2026-10-21T12:00:00.000Z',
    },
    {
      chapterNo: 2,
      title: '第二封信',
      wordCount: 3200,
      status: 'adopted',
      generations: 5,
      versions: 9,
      firstAt: '2026-10-01T10:00:00.000Z',
      lastAt: '2026-10-23T10:00:00.000Z',
    },
  ],
  editRatio: [
    { chapterNo: 1, ratio: 0.5, at: '2026-10-21T10:00:00.000Z' },
    { chapterNo: 2, ratio: 0.45, at: '2026-10-21T11:00:00.000Z' },
    { chapterNo: 3, ratio: 0.2, at: '2026-10-22T10:00:00.000Z' },
    { chapterNo: 4, ratio: 0.15, at: '2026-10-23T10:00:00.000Z' },
  ],
  targetLength: 100_000,
  writtenWords: 60_000,
};

const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  const path = url.pathname.replace(/^\/api\/v1/u, '');
  requested.push(`${path}${url.search}`);
  if (path === '/works') {
    return json({
      items: [
        {
          id: 'w1',
          title: '统计测试作品',
          genre: '悬疑',
          status: 'writing',
          targetLength: 1000000,
          wordCountCached: 123456,
          chapterCountCached: 12,
          rowVersion: 0,
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
      ],
      nextCursor: null,
    });
  }
  if (path === '/works/w1/stats') return json(STATS);
  if (path === '/works/w1/process-metrics') return json(PROCESS);
  if (path === '/works/w1') {
    return json({
      id: 'w1',
      title: '统计测试作品',
      genre: '悬疑',
      status: 'writing',
      targetLength: 1000000,
      rowVersion: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    });
  }
  return json({}, 404);
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor 超时');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

beforeEach(async () => {
  vi.stubGlobal('fetch', fetchMock);
  localStorage.setItem('novel:lastWorkId', 'w1');
  requested.length = 0;
  window.location.hash = '#/stats';
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(() => document.body.textContent?.includes('AI 生成字数') === true);
  await flush();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
});

describe('S2-UI-01 统计页', () => {
  it('7 项指标显示且数值与聚合一致', () => {
    const text = document.body.textContent ?? '';
    expect(text).toContain('总字数');
    expect(text).toContain('12.3 万');
    expect(text).toContain('章节数');
    expect(text).toContain('AI 生成字数');
    expect(text).toContain('10.0 万');
    expect(text).toContain('人工修改');
    expect(text).toContain('2.3 万（19.0%）');
    expect(text).toContain('单章平均耗时');
    expect(text).toContain('36.0s');
    expect(text).toContain('总成本');
    expect(text).toContain('¥ 0.3600');
    expect(text).toContain('套话密度');
    expect(text).toContain('1.2500');
  });

  it('按角色/模型拆分与缓存节省与 usage 同源', () => {
    expect(document.body.textContent).toContain('¥ 0.3000 · 10 次');
    expect(document.body.textContent).toContain('记忆官');
    expect(document.body.textContent).toContain('巡检官');
    expect(document.body.textContent).toContain('¥ 0.0400 · 5 次');
    expect(document.body.textContent).toContain('writer-fast');
    expect(document.querySelector('[data-testid="cache-savings"]')?.textContent).toContain('¥ 0.0120');
  });

  it('按卷筛选：选择卷 1 后请求带 volumeNo=1 并重新渲染', async () => {
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="按卷筛选"]');
    expect(select).not.toBeNull();
    await act(async () => {
      if (select !== null) {
        select.value = '1';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    await waitFor(() => requested.some((line) => line.startsWith('/works/w1/stats?volumeNo=1')));
    expect(requested.some((line) => line.includes('volumeNo=1'))).toBe(true);
  });

  it('时间范围：近 7 天请求带 from 参数', async () => {
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="时间范围"]');
    expect(select).not.toBeNull();
    await act(async () => {
      if (select !== null) {
        select.value = '7d';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    await waitFor(() => requested.some((line) => line.includes('from=')));
  });

  it('过程仪表：时速/卡文/修改率/完稿预测四块都有数据，且口径与筛选联动', async () => {
    await waitFor(() => document.body.textContent?.includes('卡文热力图') === true);

    // 卡文：每章一个格子，难产的那章更不透明
    const cells = [...document.querySelectorAll<HTMLElement>('[data-testid="heat-cell"]')];
    expect(cells).toHaveLength(2);
    const opacities = cells.map((cell) => Number(cell.style.opacity));
    expect(Math.max(...opacities)).toBeGreaterThan(0.9);
    expect(Math.min(...opacities)).toBeLessThan(0.6);

    expect(document.body.textContent).toContain('时速曲线');
    expect(document.body.textContent).toContain('时段分布');
    expect(document.querySelector('[data-testid="edit-ratio-hint"]')?.textContent).toContain('收敛');
    // 样本 4 天、波动 <50% → 给日期区间而不是「数据不足」
    expect(document.querySelector('[data-testid="eta-text"]')?.textContent).toMatch(/月/u);
    expect(document.body.textContent).toContain('还差 40000 字');

    // 过程仪表也吃时间/卷筛选参数（与主统计同源）
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="时间范围"]');
    await act(async () => {
      if (select !== null) {
        select.value = '7d';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      await Promise.resolve();
    });
    await waitFor(() => requested.some((line) => line.startsWith('/works/w1/process-metrics') && line.includes('days=7')));
  });
});
