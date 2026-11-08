/**
 * 运行期对账循环与任务心跳（两者必须同批上线）。
 *
 * 对账循环此前从未在运行期跑过（只有手动 POST）；直接打开它会把 30–90s 的长调用
 * 误判成「心跳失联」并置暂停，所以这里同时钉住「循环不重入/失败不掀翻进程/可停」
 * 与「心跳按 20s 刷在跑任务」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startReconcileLoop } from './reconcile-loop';
import { createTaskHeartbeat } from '../tasks/heartbeat';
import type { Logger } from '../logger';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('① 对账循环', () => {
  it('到点跑一次；上一轮没跑完时跳过这一拍（不重入）', async () => {
    const gate: { resolve: (() => void) | null } = { resolve: null };
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          gate.resolve = resolve;
        }),
    );
    const loop = startReconcileLoop({ run, logger, intervalMs: 1_000 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    // 第一轮还挂着：再过两拍也不该再起
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(1);

    gate.resolve?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it('单轮失败只记 warn，下一拍照常', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('PG 抖了一下')).mockResolvedValue(undefined);
    const loop = startReconcileLoop({ run, logger, intervalMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(logger.warn).toHaveBeenCalledWith('运行期对账失败（下一拍重试）', expect.anything());
    await vi.advanceTimersByTimeAsync(500);
    expect(run).toHaveBeenCalledTimes(2);
    loop.stop();
  });

  it('stop 之后不再跑', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const loop = startReconcileLoop({ run, logger, intervalMs: 500 });
    loop.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).not.toHaveBeenCalled();
    expect(loop.running).toBe(false);
  });
});

describe('② 任务心跳', () => {
  it('注册的每个 id 每拍都刷一次；注销后不再刷', async () => {
    const beat = vi.fn().mockResolvedValue(undefined);
    const registry = createTaskHeartbeat({ beat, intervalMs: 20_000 });
    registry.register('t1');
    registry.register('t2');

    await vi.advanceTimersByTimeAsync(20_000);
    expect(beat.mock.calls.map((call) => call[0]).sort()).toEqual(['t1', 't2']);

    registry.unregister('t1');
    beat.mockClear();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(beat.mock.calls.map((call) => call[0])).toEqual(['t2']);
    expect(registry.size).toBe(1);
    registry.stop();
  });

  it('单次心跳失败不影响其它任务，并回调 onError', async () => {
    const onError = vi.fn();
    const beat = vi.fn(async (taskId: string) => {
      if (taskId === 'bad') throw new Error('连接被拒绝');
    });
    const registry = createTaskHeartbeat({ beat, intervalMs: 20_000, onError });
    registry.register('bad');
    registry.register('good');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(beat).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('bad');
    registry.stop();
  });

  it('stop 后清空注册表且不再刷', async () => {
    const beat = vi.fn().mockResolvedValue(undefined);
    const registry = createTaskHeartbeat({ beat, intervalMs: 20_000 });
    registry.register('t1');
    registry.stop();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(beat).not.toHaveBeenCalled();
    expect(registry.size).toBe(0);
  });
});
