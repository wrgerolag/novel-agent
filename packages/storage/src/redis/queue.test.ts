/**
 * QueueStore 单测（S1-DATA-03 验收①）：**每个原语在 Redis 不可用时返回降级成功，绝不抛错**。
 *
 * 用内存 Redis 替身（实现 QueueCommands）模拟三种现实：
 * - 正常工作
 * - 中途被杀（命令开始抛错）——ADR-20 的「切换点在下一次命令边界」
 * - 数据全丢（FLUSHDB）——唤醒队列为空，租约消失
 */
import { describe, expect, it } from 'vitest';
import { createRedisQueue, type QueueCommands, type QueueStore } from './queue';

/** 内存 Redis（够用即止：只实现 QueueCommands 需要的命令语义）。 */
function createFakeServer(): {
  cmds: QueueCommands;
  breakIt: () => void;
  heal: () => void;
  flush: () => void;
  llen: (key: string) => number;
  published: string[];
} {
  const lists = new Map<string, string[]>();
  const strings = new Map<string, string>();
  const published: string[] = [];
  let broken = false;
  const guard = (): void => {
    if (broken) {
      const error = new Error('connect ECONNREFUSED 127.0.0.1:6380');
      (error as { errno?: string }).errno = 'ECONNREFUSED';
      throw error;
    }
  };

  const cmds: QueueCommands = {
    async lpush(key, ...values) {
      guard();
      const list = lists.get(key) ?? [];
      // 与 Redis 语义一致：LPUSH a b c 逐个头插 → 链表为 [c, b, a]；BRPOP 从尾部取 → 'a'
      for (const value of values) list.unshift(value);
      lists.set(key, list);
      return list.length;
    },
    async brpop(key) {
      guard();
      const list = lists.get(key) ?? [];
      const value = list.pop();
      return value === undefined ? null : [key, value];
    },
    async llen(key) {
      guard();
      return lists.get(key)?.length ?? 0;
    },
    async set(key, value, _mode, _ttl, _nx) {
      guard();
      // 简化：只实现 NX 语义（过期用 heal/flush 控制，测试不依赖毫秒级 TTL）
      if (strings.has(key)) return null;
      strings.set(key, value);
      return 'OK';
    },
    async pexpire(key) {
      guard();
      return strings.has(key) ? 1 : 0;
    },
    async get(key) {
      guard();
      return strings.get(key) ?? null;
    },
    async del(key) {
      guard();
      const hadString = strings.delete(key);
      const hadList = lists.delete(key);
      return hadString || hadList ? 1 : 0;
    },
    async publish(_channel, message) {
      guard();
      published.push(message);
      return 1;
    },
    async flushdb() {
      guard();
      lists.clear();
      strings.clear();
      return 'OK';
    },
    async keys(pattern) {
      guard();
      const prefix = pattern.replace(/\*$/, '');
      return [...strings.keys()].filter((key) => key.startsWith(prefix));
    },
  };

  return {
    cmds,
    breakIt: () => {
      broken = true;
    },
    heal: () => {
      broken = false;
    },
    flush: () => {
      lists.clear();
      strings.clear();
    },
    llen: (key) => lists.get(key)?.length ?? 0,
    published,
  };
}

function makeQueue(server: ReturnType<typeof createFakeServer>): QueueStore {
  return createRedisQueue({
    url: 'redis://fake:6380/0',
    client: server.cmds,
    failureCooldownMs: 1,
    runnerId: 'runner-test',
  });
}

describe('正常工作（backend=redis）', () => {
  it('wake/drainWake 走 List，rebuildWake 重建为 PG 集合', async () => {
    const server = createFakeServer();
    const queue = makeQueue(server);
    expect(await queue.wake('t1')).toMatchObject({ ok: true, degraded: false, backend: 'redis' });
    expect(await queue.wake('t2')).toMatchObject({ ok: true, degraded: false });
    expect(server.llen('queue:wake')).toBe(2);

    const drained = await queue.drainWake(0);
    expect(drained.degraded).toBe(false);
    expect(['t1', 't2']).toContain(drained.taskId);

    const rebuilt = await queue.rebuildWake(['a', 'b', 'c']);
    expect(rebuilt.rebuilt).toBe(3);
    expect(server.llen('queue:wake')).toBe(3);
    // 重建后应能按后进先出顺序取出
    expect((await queue.drainWake(0)).taskId).toBe('a');
  });

  it('租约 SET NX 语义：第二个执行者拿不到', async () => {
    const server = createFakeServer();
    const q1 = makeQueue(server);
    const q2 = createRedisQueue({
      url: 'redis://fake:6380/0',
      client: server.cmds,
      failureCooldownMs: 1,
      runnerId: 'runner-2',
    });

    const first = await q1.acquireLease('task-1');
    expect(first.acquired).toBe(true);
    expect(first.owner).toBe('runner-test');

    const second = await q2.acquireLease('task-1');
    expect(second.acquired).toBe(false);
    expect(second.owner).toBe('runner-test'); // 值里能看出谁在跑

    expect((await q1.hasLease('task-1')).present).toBe(true);
    expect((await q1.listLeases()).taskIds).toEqual(['task-1']);

    await q1.releaseLease('task-1');
    expect((await q1.hasLease('task-1')).present).toBe(false);
    expect((await q2.acquireLease('task-1')).acquired).toBe(true);
  });

  it('broadcast 发出 JSON 帧', async () => {
    const server = createFakeServer();
    const queue = makeQueue(server);
    const result = await queue.broadcast('task-1', { type: 'task_paused' });
    expect(result.degraded).toBe(false);
    expect(server.published).toEqual([JSON.stringify({ type: 'task_paused' })]);
  });
});

describe('Redis 不可用：每个原语都返回降级成功（不抛错）', () => {
  it('命令抛错后，七个原语全部命中内存兜底且 ok=true', async () => {
    const server = createFakeServer();
    const queue = makeQueue(server);
    server.breakIt(); // 模拟「运行中杀 Redis」

    const wake = await queue.wake('task-x');
    expect(wake).toMatchObject({ ok: true, degraded: true, backend: 'memory' });
    expect(wake.reason).toContain('ECONNREFUSED');

    const lease = await queue.acquireLease('task-x');
    expect(lease).toMatchObject({ ok: true, degraded: true, acquired: true });
    // 内存后端同样有互斥语义（单进程降级也要防自伤）
    const second = await queue.acquireLease('task-x');
    expect(second.acquired).toBe(false);

    expect(await queue.renewLease('task-x')).toMatchObject({ ok: true, degraded: true, renewed: true });
    expect(await queue.hasLease('task-x')).toMatchObject({ present: true, degraded: true });
    expect((await queue.listLeases()).taskIds).toEqual(['task-x']);
    expect((await queue.wakeLength()).length).toBe(1);
    expect(await queue.broadcast('task-x', { a: 1 })).toMatchObject({ ok: true, degraded: true });
    expect((await queue.drainWake(0)).taskId).toBe('task-x');
    expect(await queue.releaseLease('task-x')).toMatchObject({ ok: true, degraded: true });
    expect(await queue.reset()).toMatchObject({ ok: true, degraded: true });
  });

  it('Redis 恢复后自动交回（重新走 redis，不用重启进程）', async () => {
    const server = createFakeServer();
    const queue = makeQueue(server);
    server.breakIt();
    expect((await queue.wake('t1')).degraded).toBe(true);

    server.heal();
    await new Promise((r) => setTimeout(r, 5)); // 越过冷却窗口
    const after = await queue.wake('t2');
    expect(after.degraded).toBe(false);
    expect(after.backend).toBe('redis');
  });

  it('FLUSHDB 后租约与唤醒全丢，但原语仍不抛错（reconcile 负责重建）', async () => {
    const server = createFakeServer();
    const queue = makeQueue(server);
    await queue.wake('t1');
    await queue.acquireLease('t1');
    server.flush();

    expect((await queue.wakeLength()).length).toBe(0);
    expect((await queue.listLeases()).taskIds).toEqual([]);
    expect((await queue.hasLease('t1')).present).toBe(false);
  });
});
