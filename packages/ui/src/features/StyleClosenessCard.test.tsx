// @vitest-environment jsdom
/**
 * 贴合度卡片（P0-3）：确认「像不像」分数真的上屏、降级态给的是可执行说明而不是空表，
 * 且请求失败只显示错误、不把整个面板带崩。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StyleClosenessCard } from './StyleClosenessCard';
import type { StyleClosenessView } from '../api/client';

let root: Root | null = null;
let container: HTMLElement;

const CLOSE: StyleClosenessView = {
  targetRefId: 'r1',
  targetRefTitle: '夜航船',
  sampleCount: 8,
  score: 82,
  verdict: 'close',
  dimensions: [
    { key: 'avgSentenceLen', label: '平均句长', reference: 18.2, chapter: 17.6, bandLow: 15, bandHigh: 21, inBand: true, closeness: 0.94 },
    { key: 'dialogueRatio', label: '对话占比', reference: 0.3, chapter: 0.52, bandLow: 0.22, bandHigh: 0.38, inBand: false, closeness: 0.3 },
  ],
  note: '与《夜航船》的 8 段位置均匀取样对比：1/2 维落在参考书波动带内。分数只作观察，不拦截采纳与定稿。',
};

let view: StyleClosenessView = CLOSE;
let failRequest = false;

const fetchMock = vi.fn(async (input: string | URL | Request): Promise<Response> => {
  const url = new URL(String(input), 'http://localhost');
  if (url.pathname.endsWith('/style-closeness')) {
    if (failRequest) {
      return new Response(JSON.stringify({ code: 'E_INTERNAL', data: null, message: '计算失败' }), { status: 500 });
    }
    return new Response(JSON.stringify({ code: 0, data: view, message: '' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return new Response(JSON.stringify({ code: 0, data: {}, message: '' }), { status: 200 });
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function mount(chapterId = 'c1'): void {
  root = createRoot(container);
  act(() => {
    root?.render(<StyleClosenessCard chapterId={chapterId} />);
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  view = CLOSE;
  failRequest = false;
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

describe('仿写贴合度卡片', () => {
  it('把分数、对照书名、逐维读数与「不拦截」说明都摆出来', async () => {
    mount();
    await flush();
    expect(container.querySelector('[data-testid="style-closeness-score"]')?.textContent).toBe('82');
    expect(container.querySelector('[data-testid="style-closeness-report"]')?.textContent).toContain('夜航船');
    expect(container.querySelector('[data-testid="style-closeness-report-note"]')?.textContent).toContain('不拦截采纳与定稿');
    expect(container.querySelectorAll('[data-testid="style-closeness-dim"]').length).toBe(2);
    expect(container.querySelector('[data-testid="style-closeness-out-of-band"]')).not.toBeNull();
  });

  it('无文风锚时不画空表，给可执行的下一步', async () => {
    view = {
      ...CLOSE,
      targetRefId: null,
      targetRefTitle: '',
      score: null,
      verdict: 'no_anchor',
      dimensions: [],
      note: '当前没有文风锚：尚未采用融合方案，指定 style 角色后才有可对照的声线。',
    };
    mount();
    await flush();
    expect(container.querySelector('[data-testid="style-closeness-score"]')).toBeNull();
    expect(container.querySelector('[data-testid="style-closeness-no-score"]')?.textContent).toContain('无文风锚');
    expect(container.querySelector('[data-testid="style-closeness-no-score"]')?.textContent).toContain('style 角色');
  });

  it('取数失败只显示错误，不把面板带崩，可重新对比', async () => {
    failRequest = true;
    mount();
    await flush();
    expect(container.querySelector('[data-testid="style-closeness-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="style-closeness-reload"]')).not.toBeNull();
  });

  it('没有选中章节时不发请求也不渲染', async () => {
    mount('');
    await flush();
    expect(container.querySelector('[data-testid="style-closeness-card"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
