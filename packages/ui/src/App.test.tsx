// @vitest-environment jsdom
/**
 * S1-UI-01 验收：导航页（2026-10-24 起 10 个，含素材库与设定）+ 12 个组件示例页 axe 0 critical；
 * ⌘K 键盘完成「切页 → 命令面板 → 页内命令」。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { COMPONENT_NAMES, componentSlug } from './components';
import { NAV_PAGES } from './navigation';

let root: Root | null = null;
let container: HTMLElement;

async function renderAt(hash: string): Promise<void> {
  await act(async () => {
    window.location.hash = hash;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderApp(): Promise<void> {
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
  });
}

async function setInput(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(target: EventTarget, key: string, options: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * 全页遍历用的接口桩。
 *
 * 这里必须与真实响应**同构**：可选面板（声音卡、叙事多样性、盲评报告）都按
 * 「有就渲染、形状不对就整块不显示」写，桩里少一个数组就会在遍历时炸掉，
 * 而这类崩溃在单页测试里往往看不出来。
 */
function stubPayload(url: string): unknown {
  if (url.includes('/voice-prints')) {
    return { workId: 'w1', bibleId: null, minSamples: 5, characters: [], ready: 0, card: '' };
  }
  if (url.includes('/blind-review/report')) {
    return {
      workId: 'w1',
      n: 0,
      humanWins: 0,
      aiWins: 0,
      ties: 0,
      point: 0,
      wilsonLower: 0,
      kappa: null,
      retestPairs: 0,
      aiScoreCorrelation: null,
      scoredRatings: 0,
      ignored: 0,
      byConfidence: [],
      targets: { n: 100, point: 0.6, wilsonLower: 0.5, kappa: 0.6 },
      passes: { n: false, point: false, wilsonLower: false, kappa: null },
      verdict: '还没有评分。',
    };
  }
  if (url.includes('/blind-review')) {
    return { workId: 'w1', total: 0, skippedShort: 0, ratedTotal: 0, ratingCount: 0, pairs: [] };
  }
  if (url.includes('/narrative-diversity')) {
    return {
      workId: 'w1',
      chapters: 0,
      openingEntropy: 0,
      hookEntropy: 0,
      imageryOverlap: 0,
      openings: {},
      hooks: {},
      warnings: [],
      chapterRange: null,
    };
  }
  if (url.includes('/research/suggestions')) return { queries: [] };
  if (url.includes('/style-lexicon')) {
    return { workId: 'w1', items: [], counts: { proposed: 0, confirmed: 0, dismissed: 0 } };
  }
  if (url.includes('/research-verifications')) return { verification: null };
  if (url.includes('/research-providers')) {
    return { selected: 'none', defaultProvider: 'none', items: [] };
  }
  if (url.includes('/research')) return { batch: null };
  if (url.includes('/stats')) {
    return {
      range: { from: null, to: null, volumeNo: null },
      content: { chapterCount: 0, wordCount: 0, aiCharCount: 0, humanEditChars: 0, humanEditRatio: 0 },
      duration: { generations: 0, avgDurationMs: null },
      style: { clicheDensityAvg: 0, trend: [] },
      byVolume: [],
      usage: {
        totals: { tokensIn: 0, tokensOut: 0, cacheHitTokens: 0, cacheMissTokens: 0, costMicro: '0', calls: 0 },
        byRole: [],
        byModel: [],
        budget: {
          hasBudget: false,
          limitMicro: '0',
          usedMicro: '0',
          pct: 0,
          level: 'ok',
          action: 'warn',
          blockNew: false,
          alert80Sent: false,
          alert100Sent: false,
        },
        cacheSavingsMicro: '0',
      },
    };
  }
  if (url.includes('/process-metrics')) {
    return { daily: [], hours: [], chapters: [], editRatio: [], targetLength: null, writtenWords: 0 };
  }
  if (url.includes('/ref-library')) {
    return { items: [], total: 0, attached: 0, limit: 10, refCount: 3, participating: 0 };
  }
  if (url.includes('/refs')) return { items: [], total: 0, count: 0, limit: 10 };
  if (url.includes('/outlines')) return { items: [] };
  return { items: [], nextCursor: null };
}

beforeEach(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  document.title = '小说创作智能体';
  document.documentElement.lang = 'zh-CN';
  window.location.hash = '#/works';
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/archives/latest')) {
      return new Response(JSON.stringify({ code: 'E_NOT_FOUND', data: null, message: '尚无档案' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const data = stubPayload(url);
    return new Response(JSON.stringify({ code: 0, data, message: '' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }));
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('S1-UI-01 无障碍与键盘流程', () => {
  it('导航 11 页 + 13 组件页 + 向导/导入/档案/大纲/盲评 axe 0 critical', async () => {
    await renderApp();
    const routes = [
      ...NAV_PAGES.map((page) => `#/${page.id}`),
      ...COMPONENT_NAMES.map((name) => `#/components/${componentSlug(name)}`),
      '#/works/new',
      '#/import',
      '#/works/w1/archive',
      '#/works/w1/outline',
      '#/works/w1/blind-review',
    ];
    const failures: string[] = [];
    for (const route of routes) {
      await renderAt(route);
      const results = await axe.run(container, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] },
        rules: { 'color-contrast': { enabled: false } },
      });
      const critical = results.violations.filter((violation) => violation.impact === 'critical');
      if (critical.length > 0) {
        failures.push(`${route}: ${critical.map((violation) => violation.id).join(',')}`);
      }
    }
    expect(failures).toEqual([]);
    // 写死条数是刻意的：它是「导航/组件页增删必须被看见」的变更探测器，
    // 改成 routes.length 就永远成立、失去意义。v1.7 起 9 导航页（含素材库）+ 12 组件 + 4 特例 = 25；
    // 2026-10-24 批次 1 新增「设定」页（10 导航页）→ 26；
    // 2026-10-29 批次 6 新增「参考书」总览页（11 导航页）→ 27；
    // 2026-11-05 B1 组件库移出主导航（路由保留，入口在设置页）→ 26。
    // 2026-11-07 新增 Progress（全站唯一进度条）→ 27。
    // 2026-11-11 S-04 盲评页纳入遍历（PRD 唯一验收口径的采集界面）→ 28。
    expect(routes).toHaveLength(28);
  });

  it('13 个组件各有独立示例页并逐一枚举', async () => {
    await renderApp();
    await renderAt('#/components');
    const links = [...(container.querySelectorAll<HTMLAnchorElement>('.component-link'))];
    expect(links).toHaveLength(13);
    for (const name of COMPONENT_NAMES) {
      const slug = componentSlug(name);
      await renderAt(`#/components/${slug}`);
      expect(container.querySelector(`[data-testid="component-demo-${slug}"]`)).not.toBeNull();
      expect(container.querySelector('h1')?.textContent).toContain(name);
    }
  });

  it('⌘K：切页 → 打开命令面板 → 执行页内命令', async () => {
    await renderApp();
    expect(container.querySelector('h1')?.textContent).toContain('作品库');

    await press(window, 'k', { ctrlKey: true });
    const palette = document.querySelector('[role="dialog"][aria-label="命令面板"]');
    expect(palette).not.toBeNull();
    const input = document.querySelector<HTMLInputElement>('.command-input');
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);

    await setInput(input as HTMLInputElement, '设置');
    await press(input as HTMLInputElement, 'Enter');
    expect(window.location.hash).toBe('#/settings');
    expect(container.querySelector('h1')?.textContent).toContain('设置');

    await press(window, 'k', { ctrlKey: true });
    const secondInput = document.querySelector<HTMLInputElement>('.command-input');
    expect(secondInput).not.toBeNull();
    await setInput(secondInput as HTMLInputElement, '保存当前设置');
    await press(secondInput as HTMLInputElement, 'Enter');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.textContent).toContain('模型设置已保存');
  });

  it('Electron 桥在时顶栏出现「关闭 / 退出」并转发给壳；浏览器里两者都不渲染', async () => {
    const closeWindow = vi.fn();
    const quitApp = vi.fn();
    (globalThis as { novelDesktop?: unknown }).novelDesktop = { closeWindow, quitApp };
    await renderApp();

    const topbarButton = (label: string): HTMLButtonElement | null => {
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.topbar button'));
      return buttons.find((button) => button.textContent?.trim() === label) ?? null;
    };
    const close = topbarButton('关闭');
    expect(close).not.toBeNull();
    await act(async () => {
      close?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 关闭只转发给壳，UI 自己不去调后端接口：停服务、收回托盘还是直接退出，归主进程按偏好判。
    expect(closeWindow).toHaveBeenCalledTimes(1);
    expect(quitApp).not.toHaveBeenCalled();

    await act(async () => {
      root?.unmount();
      root = null;
    });
    delete (globalThis as { novelDesktop?: unknown }).novelDesktop;
    await renderApp();
    expect(topbarButton('关闭')).toBeNull();
    expect(topbarButton('退出')).toBeNull();
  });
});
