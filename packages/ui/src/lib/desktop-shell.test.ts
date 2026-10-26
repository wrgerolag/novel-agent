/**
 * 桌面壳探测测试。判的是「桥在不在」，所以三种缺法都要落到 null：
 * 浏览器（完全没有）、preload 版本不匹配（只有半个方法）、注入被覆盖成非函数。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { desktopShell } from './desktop-shell';

type Holder = { novelDesktop?: unknown };

afterEach(() => {
  delete (globalThis as Holder).novelDesktop;
});

describe('desktopShell', () => {
  it('浏览器里没有注入 → null（关闭按钮据此不渲染）', () => {
    expect(desktopShell()).toBeNull();
  });

  it('只有 closeToTray 的半截桥 → null，不渲染一个点了没反应的按钮', () => {
    (globalThis as Holder).novelDesktop = { closeToTray: vi.fn() };
    expect(desktopShell()).toBeNull();
  });

  it('注入被覆盖成非函数 → null', () => {
    (globalThis as Holder).novelDesktop = { closeToTray: 'yes', quitApp: 'yes' };
    expect(desktopShell()).toBeNull();
  });

  it('两个方法齐备时转发到原函数', () => {
    const closeToTray = vi.fn();
    const quitApp = vi.fn();
    (globalThis as Holder).novelDesktop = { closeToTray, quitApp, extra: 1 };
    const shell = desktopShell();
    expect(shell).not.toBeNull();
    shell?.closeToTray();
    shell?.quitApp();
    expect(closeToTray).toHaveBeenCalledTimes(1);
    expect(quitApp).toHaveBeenCalledTimes(1);
    // 只暴露这两个：桥上的其他能力（选目录、存库配置）不该从业务 UI 里可达。
    expect(Object.keys(shell ?? {})).toEqual(['closeToTray', 'quitApp']);
  });
});
