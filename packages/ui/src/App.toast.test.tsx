// @vitest-environment jsdom
/**
 * 右下角通知到点自己收：一次写作能积出多条，逐条点 × 是打扰而不是交互。
 */
'use strict';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';

let root: Root | null = null;
let container: HTMLElement;

function toastNodes(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('.ui-toast')];
}

async function click(el: Element | null): Promise<void> {
  const button = el as HTMLButtonElement | null;
  if (button === null) throw new Error('找不到按钮');
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="root"></div>';
  localStorage.clear();
  window.location.hash = '#/components/toast';
  container = document.getElementById('root') as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(<App />);
    await Promise.resolve();
  });
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('通知自动收场', () => {
  it('第 15 秒还看得见，过点后自己消失', async () => {
    const demo = container.querySelector<HTMLButtonElement>('[data-testid="component-demo-toast"] button');
    await click(demo);
    expect(toastNodes()).toHaveLength(1);

    await advance(14_000);
    expect(toastNodes()).toHaveLength(1);

    await advance(2_000);
    expect(toastNodes()).toHaveLength(0);
  });

  it('多条通知各自计时，手动关闭不影响其它条', async () => {
    const demo = container.querySelector<HTMLButtonElement>('[data-testid="component-demo-toast"] button');
    await click(demo);
    await advance(5_000);
    await click(demo);
    expect(toastNodes()).toHaveLength(2);

    // 第一条还剩 10 秒，第二条还剩 15 秒
    await advance(11_000);
    expect(toastNodes()).toHaveLength(1);

    const close = toastNodes()[0]?.querySelector<HTMLButtonElement>('button');
    await click(close ?? null);
    expect(toastNodes()).toHaveLength(0);
  });
});
