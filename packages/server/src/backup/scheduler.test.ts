/**
 * 每日备份调度（批次 7.3）：判定口径与失败降级。
 */
import { describe, expect, it, vi } from 'vitest';

import type { Logger } from '../logger';
import { startDailyBackupScheduler, shouldRunDailyBackup } from './scheduler';

const warn = vi.fn();
const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn,
  error: () => undefined,
  child: () => logger,
} as unknown as Logger;

function at(iso: string): Date {
  return new Date(iso);
}

describe('shouldRunDailyBackup：换日 + 至少 6 小时间隔', () => {
  it('从没备份过 → 要备份', () => {
    expect(shouldRunDailyBackup({ lastDailyAt: null, now: at('2026-10-24T10:00:00') })).toBe(true);
  });

  it('同一天内不重复', () => {
    expect(shouldRunDailyBackup({
      lastDailyAt: at('2026-10-24T08:00:00'),
      now: at('2026-10-24T20:00:00'),
    })).toBe(false);
  });

  it('跨日但不足 6 小时 → 等到满 6 小时再说（挡掉零点连做两次）', () => {
    expect(shouldRunDailyBackup({
      lastDailyAt: at('2026-10-23T23:30:00'),
      now: at('2026-10-24T00:30:00'),
    })).toBe(false);
  });

  it('跨日且满 6 小时 → 备份（补「应用没启动」的那天）', () => {
    expect(shouldRunDailyBackup({
      lastDailyAt: at('2026-10-23T09:00:00'),
      now: at('2026-10-24T10:00:00'),
    })).toBe(true);
  });

  it('时钟回拨也补一次，不会因为负间隔永远不备份', () => {
    expect(shouldRunDailyBackup({
      lastDailyAt: at('2026-10-25T10:00:00'),
      now: at('2026-10-24T10:00:00'),
    })).toBe(true);
  });
});

describe('startDailyBackupScheduler', () => {
  function runtimeWith(items: readonly { kind: string; createdAt: string }[]) {
    const create = vi.fn(async () => ({}));
    return { create, list: vi.fn(async () => ({ items })) };
  }

  it('当天已有 daily → 跳过不 dump', async () => {
    const runtime = runtimeWith([{ kind: 'daily', createdAt: '2026-10-24T08:00:00' }]);
    const scheduler = startDailyBackupScheduler({
      runtime,
      logger,
      now: () => at('2026-10-24T20:00:00'),
      intervalMs: 60_000,
      immediate: false,
    });
    expect(await scheduler.tick()).toBe('skipped');
    scheduler.stop();
    expect(runtime.create).not.toHaveBeenCalled();
  });

  it('跨日且无今天的备份 → 创建一次「每日自动备份」', async () => {
    const runtime = runtimeWith([{ kind: 'daily', createdAt: '2026-10-23T08:00:00' }]);
    const scheduler = startDailyBackupScheduler({
      runtime,
      logger,
      now: () => at('2026-10-24T10:00:00'),
      intervalMs: 60_000,
      immediate: false,
    });
    expect(await scheduler.tick()).toBe('created');
    scheduler.stop();
    expect(runtime.create).toHaveBeenCalledTimes(1);
    expect(runtime.create).toHaveBeenCalledWith({ kind: 'daily', label: '每日自动备份' });
  });

  it('备份失败只警告，不抛错', async () => {
    const runtime = {
      create: vi.fn(async () => {
        throw new Error('disk full');
      }),
      list: vi.fn(async () => ({ items: [] })),
    };
    const scheduler = startDailyBackupScheduler({
      runtime,
      logger,
      intervalMs: 60_000,
      immediate: false,
    });
    expect(await scheduler.tick()).toBe('failed');
    scheduler.stop();
    expect(warn).toHaveBeenCalled();
  });

  it('pre_upgrade / manual 不会被当成 daily（今天仍需补 daily）', async () => {
    const runtime = runtimeWith([
      { kind: 'pre_upgrade', createdAt: '2026-10-24T09:00:00' },
      { kind: 'manual', createdAt: '2026-10-24T09:30:00' },
    ]);
    const scheduler = startDailyBackupScheduler({
      runtime,
      logger,
      now: () => at('2026-10-24T10:00:00'),
      intervalMs: 60_000,
      immediate: false,
    });
    expect(await scheduler.tick()).toBe('created');
    scheduler.stop();
  });

  it('默认启动即判定一次（应用离线后重开能补当天）', async () => {
    const runtime = runtimeWith([]);
    const scheduler = startDailyBackupScheduler({ runtime, logger, intervalMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    scheduler.stop();
    expect(runtime.create).toHaveBeenCalledTimes(1);
  });
});
