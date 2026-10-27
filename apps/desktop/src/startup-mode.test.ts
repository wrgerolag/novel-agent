/**
 * 启动模式判定测试。
 *
 * 第一条就是那次事故的钉子：**打包 + 零参数必须起后端**。
 * 曾经它是 `argv.includes('--with-runtime')`，而双击快捷方式永远不带这个参数。
 */
import { describe, expect, it } from 'vitest';

import { shouldAskForDataRoot, shouldStartBackend } from './startup-mode';

describe('shouldStartBackend', () => {
  it('打包版不带任何参数也要起后端（双击快捷方式就是这个形状）', () => {
    expect(shouldStartBackend(['C:\\Program Files\\NovelAgent\\NovelAgent.exe'], true)).toBe(true);
  });

  it('打包版可以显式关掉（--no-runtime），用于排查壳本身', () => {
    expect(shouldStartBackend(['--no-runtime'], true)).toBe(false);
  });

  it('开发态默认不起后端，显式 --with-runtime 才起', () => {
    expect(shouldStartBackend([], false)).toBe(false);
    expect(shouldStartBackend(['--with-runtime'], false)).toBe(true);
  });

  it('冒烟路径（--spike --with-runtime）照旧起', () => {
    expect(shouldStartBackend(['--spike', '--with-runtime'], false)).toBe(true);
    expect(shouldStartBackend(['--spike'], true)).toBe(true);
  });
});

describe('shouldAskForDataRoot', () => {
  const fresh = { argv: [] as string[], isPackaged: true, defaultClusterExists: false };

  it('打包首启、没存过、默认位置也没有集群 → 问', () => {
    expect(shouldAskForDataRoot(fresh)).toBe(true);
  });

  it('默认位置已有集群 → 不再打扰', () => {
    expect(shouldAskForDataRoot({ ...fresh, defaultClusterExists: true })).toBe(false);
  });

  it('存过目录或被环境变量指定 → 不再问', () => {
    expect(shouldAskForDataRoot({ ...fresh, savedRoot: 'D:/novel-data' })).toBe(false);
    expect(shouldAskForDataRoot({ ...fresh, envRoot: 'D:/novel-data' })).toBe(false);
    // 空串不算「存过」：配置文件里写了个空值不该让向导永远消失。
    expect(shouldAskForDataRoot({ ...fresh, savedRoot: '' })).toBe(true);
  });

  it('冒烟与不起后端时不问（问了就是把一次超时变成红灯）', () => {
    expect(shouldAskForDataRoot({ ...fresh, argv: ['--spike'] })).toBe(false);
    expect(shouldAskForDataRoot({ ...fresh, isPackaged: false })).toBe(false);
    expect(shouldAskForDataRoot({ ...fresh, argv: ['--no-runtime'] })).toBe(false);
  });
});
