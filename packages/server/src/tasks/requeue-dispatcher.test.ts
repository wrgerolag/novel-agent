/**
 * 续跑派发器（S-01）。
 *
 * 盯的是三条承诺：
 * 1. 只有 `queued && requeue_count > 0` 的任务会被领（新任务由创建方自己跑，不抢跑）；
 * 2. 有恢复入口 → 交给 resumer；没有 → 落 paused + `E_TASK_NOT_RESUMABLE`（不能静默卡住）；
 * 3. resumer 抛错 → 任务落 paused + `E_TASK_FAILED`，不能停在 running 等对账。
 */
import { describe, expect, it, vi } from 'vitest';

import type { TaskRecord } from '@novel/storage';

import type { Logger } from '../logger';
import { createRequeueDispatcher } from './requeue-dispatcher';
import { createTaskResumerRegistry } from './task-resumers';

const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => logger,
} as unknown as Logger;

function taskOf(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1',
    workId: 'work-1',
    type: 'archive_extract',
    status: 'queued',
    autonomyMode: null,
    totalUnits: 10,
    doneUnits: 4,
    currentUnit: null,
    payload: null,
    resumeCursor: null,
    errorCode: null,
    errorMessage: null,
    errorMessageJson: null,
    heartbeatAt: null,
    startedAt: null,
    pausedAt: null,
    finishedAt: null,
    rowVersion: 0,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    runnerId: null,
    leaseUntil: null,
    requeueCount: 1,
    ...overrides,
  } as TaskRecord;
}

function fakeTasks(queued: readonly TaskRecord[]) {
  const paused: { id: string; errorCode: string }[] = [];
  const claimed: string[] = [];
  return {
    paused,
    claimed,
    listRequeued: vi.fn(async () => [...queued]),
    claim: vi.fn(async (id: string) => {
      const found = queued.find((task) => task.id === id);
      if (found === undefined) return null;
      claimed.push(id);
      return found;
    }),
    pause: vi.fn(async (id: string, input: { errorCode: string }) => {
      paused.push({ id, errorCode: input.errorCode });
      return taskOf({ id, status: 'paused' });
    }),
  };
}

describe('续跑派发器', () => {
  it('有恢复入口：领取后交给 resumer，不 pause', async () => {
    const tasks = fakeTasks([taskOf()]);
    const resumers = createTaskResumerRegistry();
    const resumed: string[] = [];
    resumers.register('archive_extract', async (task) => {
      resumed.push(task.id);
    });

    const dispatcher = createRequeueDispatcher({
      tasks: tasks as never,
      resumers,
      logger,
      runnerId: 'pid-test',
    });
    const result = await dispatcher.tick();

    expect(result).toEqual({ scanned: 1, claimed: 1, dispatched: 1, unsupported: 0 });
    expect(resumed).toEqual(['task-1']);
    expect(tasks.paused).toHaveLength(0);
    // 租约要写进 runner_id，才能在对账时区分「谁在跑」
    expect(tasks.claim).toHaveBeenCalledWith('task-1', { runnerId: 'pid-test', leaseMs: 300_000 });
  });

  it('没有恢复入口：落 paused 并给出 E_TASK_NOT_RESUMABLE，而不是一直停在 queued', async () => {
    const tasks = fakeTasks([taskOf({ type: 'outline_generate' })]);
    const dispatcher = createRequeueDispatcher({
      tasks: tasks as never,
      resumers: createTaskResumerRegistry(),
      logger,
      runnerId: 'pid-test',
    });

    const result = await dispatcher.tick();

    expect(result.dispatched).toBe(0);
    expect(result.unsupported).toBe(1);
    expect(tasks.paused).toEqual([{ id: 'task-1', errorCode: 'E_TASK_NOT_RESUMABLE' }]);
  });

  it('resumer 抛错：任务落 paused + E_TASK_FAILED（错误不能只进日志）', async () => {
    const tasks = fakeTasks([taskOf()]);
    const resumers = createTaskResumerRegistry();
    resumers.register('archive_extract', async () => {
      throw new Error('模型 Key 失效');
    });
    const dispatcher = createRequeueDispatcher({
      tasks: tasks as never,
      resumers,
      logger,
      runnerId: 'pid-test',
    });

    await dispatcher.tick();
    // resumer 是 fire-and-forget，等它的 catch 跑完
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(tasks.paused).toEqual([{ id: 'task-1', errorCode: 'E_TASK_FAILED' }]);
  });
});
