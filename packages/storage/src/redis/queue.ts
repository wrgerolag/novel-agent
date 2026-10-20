/**
 * QueueStore —— Redis 三职责的唯一入口（ADR-07 / ADR-20）。
 *
 * 三个原语：`wake`（唤醒信号，可丢）/ `acquireLease`+`renew`（互斥，可丢）/
 * `broadcast`（纯展示扇出，可丢）。
 *
 * **核心纪律（验收①）：Redis 不可用时每个原语都返回「降级成功」，绝不抛错。**
 * 依据 ADR-20 降级矩阵：单章生成照跑、批量连写改进程内队列、多标签页扇出退化为轮询。
 * 因此本类不是「Redis 封装」，而是「Redis + 进程内兜底」的组合：
 * - Redis 可用 → 命令走 Redis（跨标签页/跨重启共享）
 * - Redis 不可用 / 命令失败 → 自动落到内存实现，返回值标 `degraded: true` 并带原因
 *
 * 事实源纪律：**这里不写任何业务状态**。租约丢了 PG 的 heartbeat 会接管；
 * 唤醒丢了 reconcileTick 会从 `tasks(status='queued')` 重建。
 */
'use strict';

import Redis from 'ioredis';

/** 三个原语的统一返回：永远 ok（除非调用参数非法）。 */
export interface PrimitiveResult {
  readonly ok: true;
  /** 本次实际生效的后端。 */
  readonly backend: 'redis' | 'memory';
  /** true = Redis 不可用，已走内存兜底（对应 warning E_REDIS_DEGRADED）。 */
  readonly degraded: boolean;
  /** 降级原因（degraded 时必有）。 */
  readonly reason?: string;
}

export interface LeaseResult extends PrimitiveResult {
  /** 是否拿到租约（Redis 用 SET NX；内存用 Map）。 */
  readonly acquired: boolean;
  /** 当前持有者标识（本项目单进程，值为 runnerId）。 */
  readonly owner: string | null;
}

export interface LeaseSnapshot {
  readonly taskIds: readonly string[];
  readonly degraded: boolean;
}

export interface QueueStore {
  /** 实际后端（reconcile 报告与 /doctor 展示用）。 */
  backend(): 'redis' | 'memory';
  /** 唤醒信号（LPUSH queue:wake）。 */
  wake(taskId: string): Promise<PrimitiveResult>;
  /** 取走一个唤醒信号（BRPOP，超时返回 null）；Redis 不可用时读内存队列。 */
  drainWake(timeoutSec: number): Promise<{ taskId: string | null; degraded: boolean }>;
  /** 当前唤醒队列长度（reconcile 判「Redis 丢数据」用）。 */
  wakeLength(): Promise<{ length: number; degraded: boolean }>;
  /** 获取租约（SET NX PX ttl）。 */
  acquireLease(taskId: string, ttlMs?: number): Promise<LeaseResult>;
  /** 续租（仅当自己持有；Redis 用 PEXPIRE）。 */
  renewLease(taskId: string, ttlMs?: number): Promise<PrimitiveResult & { renewed: boolean }>;
  /** 释放租约。 */
  releaseLease(taskId: string): Promise<PrimitiveResult>;
  /** 查询单个租约（不刷新 TTL）。 */
  hasLease(taskId: string): Promise<{ present: boolean; degraded: boolean }>;
  /** 扫描全部租约（不变式 I1/I3 判定）。 */
  listLeases(): Promise<LeaseSnapshot>;
  /** 用 PG 的 queued 集合整体重建唤醒队列（DEL + LPUSH；reconcile/redis-rebuild 用）。 */
  rebuildWake(taskIds: readonly string[]): Promise<PrimitiveResult & { rebuilt: number }>;
  /** 广播（PUBLISH events:task:{id}；丢帧可接受）。 */
  broadcast(taskId: string, payload: unknown): Promise<PrimitiveResult>;
  /** 清空本项目键空间（redis-rebuild / POC 用；仅 memory 后端时清内存）。 */
  reset(): Promise<PrimitiveResult>;
  /** 关闭客户端（测试与优雅退出用）。 */
  close(): Promise<void>;
}

export interface RedisQueueOptions {
  readonly url: string;
  /** 键前缀（测试隔离；默认空）。 */
  readonly keyPrefix?: string;
  /** 租约 TTL（默认 30s，ADR-07）。 */
  readonly leaseTtlMs?: number;
  /** 单条命令超时（默认 500ms：Redis 卡住时不能拖住写作请求）。 */
  readonly commandTimeoutMs?: number;
  /** 失败后的冷却窗口（默认 5s：避免每条命令都先等超时）。 */
  readonly failureCooldownMs?: number;
  /** 注入命令实现（测试替身；默认按 url 建 ioredis）。 */
  readonly client?: QueueCommands;
  /** 运行者标识（写进租约值，便于排查「谁在跑」）。 */
  readonly runnerId?: string;
}

/** QueueStore 需要的 Redis 命令子集（注入替身只需实现这些）。 */
export interface QueueCommands {
  lpush(key: string, ...values: string[]): Promise<unknown>;
  brpop(key: string, timeoutSec: number): Promise<[string, string] | null>;
  llen(key: string): Promise<number>;
  set(key: string, value: string, mode: 'PX', ttl: number, nx: 'NX'): Promise<'OK' | null>;
  pexpire(key: string, ttl: number): Promise<number>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  flushdb(): Promise<unknown>;
  keys(pattern: string): Promise<string[]>;
}

/** 键名约定（ADR-07 原文；前缀只用于测试隔离）。 */
export function queueKeys(prefix = ''): {
  wake: string;
  delayed: string;
  lease: (taskId: string) => string;
  events: (taskId: string) => string;
  leasePattern: string;
} {
  const p = prefix === '' ? '' : `${prefix}:`;
  return {
    wake: `${p}queue:wake`,
    delayed: `${p}queue:delayed`,
    lease: (taskId) => `${p}lease:task:${taskId}`,
    events: (taskId) => `${p}events:task:${taskId}`,
    leasePattern: `${p}lease:task:*`,
  };
}

/** ioredis → QueueCommands（失败快、不重连、不排队：Redis 卡住必须让位给内存兜底）。 */
function createIoredisCommands(url: string, commandTimeoutMs: number): { cmds: QueueCommands; client: Redis } {
  const client = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: commandTimeoutMs,
    commandTimeout: commandTimeoutMs,
    retryStrategy: () => null,
  });
  client.on('error', () => undefined); // 无监听会打 Unhandled error event，污染 JSON 日志

  const cmds: QueueCommands = {
    lpush: (key, ...values) => client.lpush(key, ...values),
    brpop: async (key, timeoutSec) => {
      const reply = await client.brpop(key, timeoutSec);
      return reply === null ? null : [reply[0], reply[1]];
    },
    llen: (key) => client.llen(key),
    set: (key, value, mode, ttl, nx) => client.set(key, value, mode, ttl, nx),
    pexpire: (key, ttl) => client.pexpire(key, ttl),
    get: (key) => client.get(key),
    del: (key) => client.del(key),
    publish: (channel, message) => client.publish(channel, message),
    flushdb: () => client.flushdb(),
    keys: (pattern) => client.keys(pattern),
  };
  return { cmds, client };
}

/**
 * 构造 QueueStore。
 *
 * 降级策略细节：一次失败后进入 `failureCooldownMs` 冷却窗口，窗口内直接走内存，
 * 不重复等超时——否则 Redis 挂掉时每条命令都白等 500ms，写作请求会被拖慢。
 */
export function createRedisQueue(options: RedisQueueOptions): QueueStore {
  const keys = queueKeys(options.keyPrefix ?? '');
  const ttlMs = options.leaseTtlMs ?? 30_000;
  const commandTimeoutMs = options.commandTimeoutMs ?? 500;
  const cooldownMs = options.failureCooldownMs ?? 5_000;
  const runnerId = options.runnerId ?? `runner-${process.pid}`;

  const owned = options.client === undefined
    ? createIoredisCommands(options.url, commandTimeoutMs)
    : { cmds: options.client, client: null };
  const cmds = owned.cmds;

  // ── 内存兜底（进程内队列 + 租约表；重启即清空，正确性由 PG 检查点保证）──
  const memWake: string[] = [];
  const memLeases = new Map<string, { owner: string; expiresAt: number }>();

  let lastFailureAt = 0;
  let lastReason = '';

  function inCooldown(): boolean {
    return Date.now() - lastFailureAt < cooldownMs;
  }

  function markFailure(error: unknown): void {
    lastFailureAt = Date.now();
    lastReason = (error as Error).message ?? String(error);
  }

  /** Redis 是否可用于下一次命令（冷却结束 + 已连接）。 */
  async function redisReady(): Promise<boolean> {
    if (inCooldown()) return false;
    if (owned.client === null) return true; // 注入替身：总认为可用，失败再降级
    const statusOf = (): string => (owned.client === null ? 'none' : String(owned.client.status));
    if (statusOf() === 'ready') return true;
    try {
      await owned.client.connect();
      return statusOf() === 'ready';
    } catch (error) {
      markFailure(error);
      return false;
    }
  }

  function memoryResult(): PrimitiveResult {
    return { ok: true, backend: 'memory', degraded: true, reason: lastReason === '' ? 'redis_unavailable' : lastReason };
  }

  async function withRedis<T>(
    op: (cmds: QueueCommands) => Promise<T>,
    fallback: () => T,
  ): Promise<{ value: T; degraded: boolean }> {
    if (await redisReady()) {
      try {
        return { value: await op(cmds), degraded: false };
      } catch (error) {
        markFailure(error);
      }
    }
    return { value: fallback(), degraded: true };
  }

  const leaseKeyOf = (taskId: string): string => keys.lease(taskId);

  return {
    backend: () => (inCooldown() || (owned.client !== null && String(owned.client.status) !== 'ready') ? 'memory' : 'redis'),

    async wake(taskId) {
      const { degraded } = await withRedis(
        (c) => c.lpush(keys.wake, taskId),
        () => {
          if (!memWake.includes(taskId)) memWake.unshift(taskId);
          return 0;
        },
      );
      return degraded ? memoryResult() : { ok: true, backend: 'redis', degraded: false };
    },

    async drainWake(timeoutSec) {
      const result = await withRedis(
        (c) => c.brpop(keys.wake, timeoutSec),
        () => (memWake.length === 0 ? null : ([keys.wake, memWake.pop() as string] as [string, string])),
      );
      const reply = result.value;
      return { taskId: reply === null ? null : reply[1], degraded: result.degraded };
    },

    async wakeLength() {
      const result = await withRedis(
        (c) => c.llen(keys.wake),
        () => memWake.length,
      );
      return { length: result.value, degraded: result.degraded };
    },

    async acquireLease(taskId, ttl = ttlMs) {
      const result = await withRedis(
        (c) => c.set(leaseKeyOf(taskId), runnerId, 'PX', ttl, 'NX'),
        () => {
          const now = Date.now();
          const existing = memLeases.get(taskId);
          if (existing !== undefined && existing.expiresAt > now) return null;
          memLeases.set(taskId, { owner: runnerId, expiresAt: now + ttl });
          return 'OK' as const;
        },
      );
      const acquired = result.value === 'OK';
      // 没拿到时要回答「谁在跑」：SET NX 失败只回 nil，必须再 GET 一次
      const currentOwner = acquired
        ? runnerId
        : (
            await withRedis(
              (c) => c.get(leaseKeyOf(taskId)),
              () => memLeases.get(taskId)?.owner ?? null,
            )
          ).value;
      if (result.degraded) {
        return {
          ...memoryResult(),
          acquired,
          owner: currentOwner,
        };
      }
      return {
        ok: true,
        backend: 'redis',
        degraded: false,
        acquired,
        owner: currentOwner,
      };
    },

    async renewLease(taskId, ttl = ttlMs) {
      const result = await withRedis(
        async (c) => {
          const owner = await c.get(leaseKeyOf(taskId));
          if (owner !== runnerId) return 0;
          return c.pexpire(leaseKeyOf(taskId), ttl);
        },
        () => {
          const existing = memLeases.get(taskId);
          if (existing === undefined || existing.owner !== runnerId) return 0;
          existing.expiresAt = Date.now() + ttl;
          return 1;
        },
      );
      const renewed = result.value === 1;
      return { ...(result.degraded ? memoryResult() : { ok: true, backend: 'redis' as const, degraded: false }), renewed };
    },

    async releaseLease(taskId) {
      const { degraded } = await withRedis(
        async (c) => c.del(leaseKeyOf(taskId)),
        () => {
          memLeases.delete(taskId);
          return 0;
        },
      );
      return degraded ? memoryResult() : { ok: true, backend: 'redis', degraded: false };
    },

    async hasLease(taskId) {
      const result = await withRedis(
        async (c) => (await c.get(leaseKeyOf(taskId))) !== null,
        () => {
          const existing = memLeases.get(taskId);
          return existing !== undefined && existing.expiresAt > Date.now();
        },
      );
      return { present: result.value, degraded: result.degraded };
    },

    async listLeases() {
      const result = await withRedis(
        async (c) => {
          const found = await c.keys(keys.leasePattern);
          return found.map((key) => key.slice(key.lastIndexOf(':') + 1));
        },
        () => {
          const now = Date.now();
          return [...memLeases.entries()]
            .filter(([, v]) => v.expiresAt > now)
            .map(([id]) => id);
        },
      );
      return { taskIds: result.value, degraded: result.degraded };
    },

    async rebuildWake(taskIds) {
      const ids = [...taskIds];
      const { degraded } = await withRedis(
        async (c) => {
          await c.del(keys.wake);
          if (ids.length > 0) await c.lpush(keys.wake, ...ids);
          return ids.length;
        },
        () => {
          memWake.length = 0;
          for (const id of [...ids].reverse()) memWake.push(id);
          return ids.length;
        },
      );
      return {
        ...(degraded ? memoryResult() : { ok: true as const, backend: 'redis' as const, degraded: false }),
        rebuilt: ids.length,
      };
    },

    async broadcast(taskId, payload) {
      const { degraded } = await withRedis(
        (c) => c.publish(keys.events(taskId), JSON.stringify(payload)),
        () => 0, // 内存模式不广播（多标签页扇出退化为轮询，ADR-20 矩阵第 5 行）
      );
      return degraded ? memoryResult() : { ok: true, backend: 'redis', degraded: false };
    },

    async reset() {
      const { degraded } = await withRedis(
        (c) => c.flushdb(),
        () => {
          memWake.length = 0;
          memLeases.clear();
          return 'OK';
        },
      );
      return degraded ? memoryResult() : { ok: true, backend: 'redis', degraded: false };
    },

    async close() {
      owned.client?.disconnect();
    },
  };
}
