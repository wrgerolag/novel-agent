/**
 * 资源调度器与单执行器。
 *
 * 这一层解决的是「本机一张卡、多个长任务各说各话」：此前靠各处手写
 * `parkOllamaEmbedding` 单点让位，谁需要谁加一行，没人知道还有几处在抢。
 * 现在「本地主笔」变成显式租约：同刻只发一张，FIFO 排队并记录等待时长；
 * 云端模型不排队。执行器把「启动→心跳→租约→落定」收成一份。
 */
import { describe, expect, it, vi } from 'vitest';
import { createResourceScheduler } from './resource-scheduler';
import { createTaskExecutor, needsLocalWriter } from './task-executor';
import { createTaskHeartbeat } from './heartbeat';
import type { Logger } from '../logger';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  const gate: { resolve: () => void } = { resolve: () => undefined };
  const promise = new Promise<void>((resolve) => {
    gate.resolve = resolve;
  });
  return { promise, resolve: () => gate.resolve() };
}

function fakeTasks(type: string): {
  readonly started: string[];
  readonly completed: string[];
  readonly paused: { id: string; code: string }[];
  readonly status: { value: string };
  getById(id: string): Promise<{ status: string; type: string } | null>;
  start(id: string): Promise<unknown>;
  complete(id: string): Promise<unknown>;
  pause(id: string, input: { errorCode: string }): Promise<unknown>;
} {
  const started: string[] = [];
  const completed: string[] = [];
  const paused: { id: string; code: string }[] = [];
  const status = { value: 'running' };
  return {
    started,
    completed,
    paused,
    status,
    getById: async () => ({ status: status.value, type }),
    start: async (id: string) => {
      started.push(id);
    },
    complete: async (id: string) => {
      completed.push(id);
    },
    pause: async (id: string, input: { errorCode: string }) => {
      paused.push({ id, code: input.errorCode });
    },
  };
}

function fakeScheduler(): ReturnType<typeof createResourceScheduler> & { readonly acquired: string[] } {
  const acquired: string[] = [];
  const scheduler = createResourceScheduler({
    parkEmbedding: async () => ({ parked: true, note: '已让位' }),
  });
  const original = scheduler.acquire.bind(scheduler);
  return Object.assign(scheduler, {
    acquired,
    acquire: (kind: 'local_writer', meta: { scene: string; taskId?: string | null }) => {
      acquired.push(meta.scene);
      return original(kind, meta);
    },
  });
}

function noopHeartbeat(): ReturnType<typeof createTaskHeartbeat> {
  return createTaskHeartbeat({ beat: async () => undefined, intervalMs: 60_000 });
}

describe('① 本地主笔租约：同刻只发一张，FIFO 排队', () => {
  it('第二个申请者必须等第一个释放；等待时长如实记账', async () => {
    let clock = 0;
    const scheduler = createResourceScheduler({
      parkEmbedding: async () => ({ parked: false, note: '' }),
      now: () => clock,
    });
    const first = await scheduler.acquire('local_writer', { scene: '单章生成', taskId: 't1' });
    expect(scheduler.stats()).toEqual({ held: 1, queued: 0 });

    const waiting = scheduler.acquire('local_writer', { scene: '档案抽取', taskId: 't2' });
    expect(scheduler.stats()).toEqual({ held: 1, queued: 1 });

    // 排队 500ms 之后第一张才释放
    clock = 500;
    first.release();
    const second = await waiting;
    expect(second.scene).toBe('档案抽取');
    expect(second.waitedMs).toBe(500);
    expect(scheduler.stats()).toEqual({ held: 1, queued: 0 });
    second.release();
    expect(scheduler.stats()).toEqual({ held: 0, queued: 0 });
  });

  it('重复 release 不会把占用数减成负数，也不会误放行下一位', async () => {
    const scheduler = createResourceScheduler({ parkEmbedding: async () => ({ parked: false, note: '' }) });
    const lease = await scheduler.acquire('local_writer', { scene: 'a' });
    const pending = scheduler.acquire('local_writer', { scene: 'b' });
    lease.release();
    lease.release();
    expect(scheduler.stats().held).toBe(1);
    (await pending).release();
    expect(scheduler.stats()).toEqual({ held: 0, queued: 0 });
  });

  it('dispose 会拒绝排队者，进程退出不悬挂', async () => {
    const scheduler = createResourceScheduler({ parkEmbedding: async () => ({ parked: false, note: '' }) });
    await scheduler.acquire('local_writer', { scene: 'a' });
    const pending = scheduler.acquire('local_writer', { scene: 'b' });
    scheduler.dispose();
    await expect(pending).rejects.toThrow(/已关闭/u);
  });
});

describe('② 让位只有这一个入口', () => {
  it('yieldEmbedding 透传 park 结果；park 抛错不传染业务', async () => {
    const ok = createResourceScheduler({ parkEmbedding: async () => ({ parked: true, note: '已卸' }) });
    expect(await ok.yieldEmbedding('档案抽取')).toEqual({ parked: true, note: '已卸' });

    const failing = createResourceScheduler({
      parkEmbedding: async () => {
        throw new Error('连接被拒绝');
      },
    });
    const result = await failing.yieldEmbedding('档案抽取');
    expect(result.parked).toBe(false);
    expect(result.note).toContain('连接被拒绝');
  });
});

describe('③ 单执行器：生命周期与租约', () => {
  it('本机主笔任务：启动 → 拿租约 → 完成 → 释放；心跳注册与注销成对', async () => {
    const tasks = fakeTasks('chapter_write_batch');
    const scheduler = fakeScheduler();
    const heartbeat = noopHeartbeat();
    const events: string[] = [];
    const originalRegister = heartbeat.register.bind(heartbeat);
    const originalUnregister = heartbeat.unregister.bind(heartbeat);
    heartbeat.register = (id: string) => {
      events.push(`register:${id}`);
      originalRegister(id);
    };
    heartbeat.unregister = (id: string) => {
      events.push(`unregister:${id}`);
      originalUnregister(id);
    };

    const executor = createTaskExecutor({
      tasks,
      heartbeat,
      scheduler,
      isLocalWriterModel: async () => true,
      logger,
    });
    await executor.run({ taskId: 't1', scene: '批量写章', run: async () => undefined });

    expect(tasks.started).toEqual(['t1']);
    expect(tasks.completed).toEqual(['t1']);
    expect(scheduler.acquired).toEqual(['批量写章']);
    expect(scheduler.stats()).toEqual({ held: 0, queued: 0 });
    expect(events).toEqual(['register:t1', 'unregister:t1']);
  });

  it('云端模型不排队：租约一次都不申请', async () => {
    const tasks = fakeTasks('outline_candidates_generate');
    const scheduler = fakeScheduler();
    const executor = createTaskExecutor({
      tasks,
      heartbeat: noopHeartbeat(),
      scheduler,
      isLocalWriterModel: async () => false,
      logger,
    });
    await executor.run({ taskId: 't1', scene: '大纲候选', run: async () => undefined });
    expect(scheduler.acquired).toEqual([]);
    expect(tasks.completed).toEqual(['t1']);
  });

  it('不需要对话模型的任务（解析）不走租约', async () => {
    const tasks = fakeTasks('ref_parse');
    const scheduler = fakeScheduler();
    const executor = createTaskExecutor({
      tasks,
      heartbeat: noopHeartbeat(),
      scheduler,
      isLocalWriterModel: async () => true,
      logger,
    });
    await executor.run({ taskId: 't1', scene: '解析参考书', run: async () => undefined });
    expect(scheduler.acquired).toEqual([]);
    expect(needsLocalWriter('ref_parse')).toBe(false);
  });

  it('取消不写成失败：完成前发现任务已被取消就静默收尾', async () => {
    const tasks = fakeTasks('chapter_write');
    const executor = createTaskExecutor({
      tasks,
      heartbeat: noopHeartbeat(),
      scheduler: fakeScheduler(),
      isLocalWriterModel: async () => false,
      logger,
    });
    await executor.run({
      taskId: 't1',
      scene: '单章生成',
      run: async () => {
        tasks.status.value = 'cancelled';
      },
    });
    expect(tasks.completed).toEqual([]);
    expect(tasks.paused).toEqual([]);
  });

  it('失败走调用方口径（onFailure），且租约一定释放', async () => {
    const tasks = fakeTasks('chapter_write_batch');
    const scheduler = fakeScheduler();
    const failures: string[] = [];
    const executor = createTaskExecutor({
      tasks,
      heartbeat: noopHeartbeat(),
      scheduler,
      isLocalWriterModel: async () => true,
      logger,
    });
    await executor.run({
      taskId: 't1',
      scene: '批量写章',
      onFailure: async (error) => {
        failures.push(error instanceof Error ? error.message : String(error));
      },
      run: async () => {
        throw new Error('上游超时');
      },
    });
    expect(failures).toEqual(['上游超时']);
    expect(tasks.paused).toEqual([]);
    expect(scheduler.stats()).toEqual({ held: 0, queued: 0 });
  });

  it('并发两个本机任务：第二个在本执行器里排队，不会同时进模型', async () => {
    const order: string[] = [];
    const gates = { first: deferred(), second: deferred() };
    const scheduler = createResourceScheduler({ parkEmbedding: async () => ({ parked: false, note: '' }) });
    const executor = createTaskExecutor({
      tasks: fakeTasks('chapter_write'),
      heartbeat: noopHeartbeat(),
      scheduler,
      isLocalWriterModel: async () => true,
      logger,
    });
    const first = executor.run({
      taskId: 't1',
      scene: '单章A',
      run: async () => {
        order.push('A:enter');
        await gates.first.promise;
        order.push('A:leave');
      },
    });
    const second = executor.run({
      taskId: 't2',
      scene: '单章B',
      run: async () => {
        order.push('B:enter');
        gates.second.resolve();
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['A:enter']);
    gates.first.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['A:enter', 'A:leave', 'B:enter']);
    expect(scheduler.stats()).toEqual({ held: 0, queued: 0 });
  });
});
