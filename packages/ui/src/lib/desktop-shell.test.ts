/**
 * 桌面壳探测测试。判的是「桥在不在」，所以三种缺法都要落到 null：
 * 浏览器（完全没有）、preload 版本不匹配（只有半个方法）、注入被覆盖成非函数。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { desktopShell } from './desktop-shell';

type Holder = { novelDesktop?: unknown };

const VALID_INFO = {
  appVersion: '0.1.0',
  databaseSource: 'external',
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  database: 'novel_agent',
  serverVersion: '16.10',
  dataDirectory: 'C:/Program Files/PostgreSQL/16/data',
  dataRoot: 'C:/Users/x/AppData/Local/novel-agent',
  backendRunning: true,
  closeAction: 'tray',
  shortcut: 'CommandOrControl+Alt+N',
  passwordSaved: true,
};

afterEach(() => {
  delete (globalThis as Holder).novelDesktop;
});

describe('desktopShell', () => {
  it('浏览器里没有注入 → null（关闭按钮与桌面分栏据此不渲染）', () => {
    expect(desktopShell()).toBeNull();
  });

  it('只有 closeWindow 的半截桥 → null，不渲染一个点了没反应的按钮', () => {
    (globalThis as Holder).novelDesktop = { closeWindow: vi.fn() };
    expect(desktopShell()).toBeNull();
  });

  it('注入被覆盖成非函数 → null', () => {
    (globalThis as Holder).novelDesktop = { closeWindow: 'yes', quitApp: 'yes' };
    expect(desktopShell()).toBeNull();
  });

  it('只暴露约定的方法，桥上的其他能力不可达', () => {
    (globalThis as Holder).novelDesktop = {
      closeWindow: vi.fn(),
      quitApp: vi.fn(),
      getInfo: vi.fn(),
      saveDatabase: vi.fn(),
      setPreferences: vi.fn(),
      applyModelSelection: vi.fn(),
      chooseDataRoot: vi.fn(),
    };
    expect(Object.keys(desktopShell() ?? {})).toEqual([
      'closeWindow',
      'quitApp',
      'getInfo',
      'saveDatabase',
      'setPreferences',
      'applyModelSelection',
    ]);
  });

  it('closeWindow / quitApp 各自转发到原函数，不混在一起', async () => {
    const closeWindow = vi.fn();
    const quitApp = vi.fn();
    (globalThis as Holder).novelDesktop = { closeWindow, quitApp };
    const shell = desktopShell();
    shell?.closeWindow();
    shell?.quitApp();
    expect(closeWindow).toHaveBeenCalledTimes(1);
    expect(quitApp).toHaveBeenCalledTimes(1);
  });

  it('getInfo 校验形状：坏数据返回 null 而不是渲染半截设置页', async () => {
    for (const bad of [undefined, null, 'x', {}, { ...VALID_INFO, closeAction: 'minimize' }, { ...VALID_INFO, databaseSource: 'remote' }]) {
      (globalThis as Holder).novelDesktop = {
        closeWindow: vi.fn(),
        quitApp: vi.fn(),
        getInfo: async () => bad,
      };
      expect(await desktopShell()?.getInfo()).toBeNull();
    }
    (globalThis as Holder).novelDesktop = {
      closeWindow: vi.fn(),
      quitApp: vi.fn(),
      getInfo: async () => VALID_INFO,
    };
    expect(await desktopShell()?.getInfo()).toMatchObject({ databaseSource: 'external', port: 5432 });
  });

  it('桥上没有 getInfo（旧 preload）时不抛错，只报读不到', async () => {
    (globalThis as Holder).novelDesktop = { closeWindow: vi.fn(), quitApp: vi.fn() };
    expect(await desktopShell()?.getInfo()).toBeNull();
  });

  it('saveDatabase / setPreferences 把主进程的错误文字原样带回，null 表示成功', async () => {
    (globalThis as Holder).novelDesktop = {
      closeWindow: vi.fn(),
      quitApp: vi.fn(),
      saveDatabase: async () => '库名不得含空白或换行',
      setPreferences: async () => null,
    };
    const shell = desktopShell();
    expect(await shell?.saveDatabase({ source: 'external', database: 'a b' })).toBe('库名不得含空白或换行');
    expect(await shell?.setPreferences({ closeAction: 'quit' })).toBeNull();
  });
});
