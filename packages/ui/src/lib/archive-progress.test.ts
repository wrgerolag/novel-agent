/**
 * 档案抽取进度读数与等待口径（纯逻辑）：
 * 关键是「超时 ≠ 失败」——任务在后台还在跑，界面不能谎报失败让人重来一遍。
 */
'use strict';

import { describe, expect, it, vi } from 'vitest';
import { ARCHIVE_POLL_MS, archiveProgressText, watchArchiveTask } from './archive-progress';

const task = (over: Partial<{ type: string; status: string; doneUnits: number; totalUnits: number; currentUnit: string | null; errorCode: string | null }>) => ({
  type: 'archive_extract',
  status: 'running',
  doneUnits: 0,
  totalUnits: 0,
  currentUnit: null,
  errorCode: null,
  ...over,
});

describe('archiveProgressText', () => {
  it('有分母时报「done/total 批」并带上正在处理的单位', () => {
    expect(archiveProgressText(task({ doneUnits: 3, totalUnits: 200, currentUnit: 'ch4' }))).toBe('3/200 批 · 正在 ch4');
  });

  it('抽样建档按「本」计，不冒充逐章批次', () => {
    expect(
      archiveProgressText(task({ type: 'archive_quick_extract', doneUnits: 1, totalUnits: 3, currentUnit: 'book2' })),
    ).toBe('1/3 本 · 正在 book2');
  });

  it('没有分母或还没开始时也给出可读的一行，不出现 0/0 或 undefined', () => {
    expect(archiveProgressText(task({ doneUnits: 5, totalUnits: 0 }))).toBe('5 批');
    expect(archiveProgressText(task({ doneUnits: 0, totalUnits: 200, currentUnit: '' }))).toBe('0/200 批');
    expect(archiveProgressText(task({ doneUnits: Number.NaN, totalUnits: Number.NaN }))).toBe('0 批');
  });
});

describe('watchArchiveTask', () => {
  it('完成即返回 completed，并把最后一次进度带出来', async () => {
    const polls = [task({ status: 'running', doneUnits: 1, totalUnits: 200 }), task({ status: 'completed', doneUnits: 200, totalUnits: 200 })];
    const result = await watchArchiveTask({
      deadlineAt: 1000,
      now: () => 0,
      sleep: async () => undefined,
      poll: async () => polls.shift() as never,
    });
    expect(result).toEqual({ kind: 'completed', progress: '200/200 批' });
  });

  it('真失败（failed）返回 failed 并带错误码', async () => {
    const result = await watchArchiveTask({
      deadlineAt: 1000,
      now: () => 0,
      sleep: async () => undefined,
      poll: async () => task({ status: 'failed', doneUnits: 7, totalUnits: 200, errorCode: 'E_MODEL_UNAVAILABLE' }) as never,
    });
    expect(result).toEqual({ kind: 'failed', reason: 'E_MODEL_UNAVAILABLE', progress: '7/200 批' });
  });

  it('用户主动取消（canceled）单独成一档，不按失败处理', async () => {
    const result = await watchArchiveTask({
      deadlineAt: 1000,
      now: () => 0,
      sleep: async () => undefined,
      poll: async () => task({ status: 'canceled', doneUnits: 4, totalUnits: 200 }) as never,
    });
    expect(result).toEqual({ kind: 'canceled', progress: '4/200 批' });
  });

  it('服务端真实口径是 cancelled（双 l）：同样按取消处理，不能当「还在跑」', async () => {
    const result = await watchArchiveTask({
      deadlineAt: 1000,
      now: () => 0,
      sleep: async () => undefined,
      poll: async () => task({ status: 'cancelled', doneUnits: 9, totalUnits: 200 }) as never,
    });
    expect(result).toEqual({ kind: 'canceled', progress: '9/200 批' });
  });

  it('超过观察窗口只报 running，不判失败，也不无限轮询', async () => {
    const sleep = vi.fn(async (_ms: number) => undefined);
    let clock = 0;
    const seen: string[] = [];
    const result = await watchArchiveTask({
      deadlineAt: 4_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        await sleep(ms);
      },
      onProgress: (text) => seen.push(text),
      poll: async () => task({ doneUnits: 2, totalUnits: 200, currentUnit: 'ch3' }) as never,
    });
    expect(result).toEqual({ kind: 'running', progress: '2/200 批 · 正在 ch3' });
    // 4000ms 窗口、每次 sleep 1500ms → 轮询到窗口边界就交还（0→1500→3000→4500）
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledWith(ARCHIVE_POLL_MS);
    // 进度是每轮都往外报的，只在结束时报一次等于没有进度
    expect(seen).toHaveLength(4);
  });
});
