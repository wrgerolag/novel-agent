/**
 * FakeRedisCommands —— Redis **命令层**替身（S1-DATA-03）。
 *
 * 与 `RedisStub` 的分工：`RedisStub` 实现的是 `RedisProbe`（ping / aof），用于
 * EX-23 的连通性判定；本替身实现 `QueueCommands`（LPUSH/BRPOP/SET NX/PUBLISH/KEYS/FLUSHDB），
 * 用于验证 QueueStore 三原语与 reconcile 在「Redis 丢数据 / 中途被杀」下的行为。
 *
 * 三种故障可切换（切换点在下一次命令边界，符合 ADR-20）：
 * - `breakIt()`  命令开始抛 ECONNREFUSED（模拟杀进程 / 掉线）
 * - `heal()`     恢复
 * - `flush()`    数据全丢（模拟 FLUSHDB / 零持久化重启）
 */
'use strict';

import type { QueueCommands } from '../../redis/queue';

export interface FakeRedisCommands extends QueueCommands {
  /** 之后所有命令抛连接错误。 */
  breakIt(): void;
  /** 恢复可用。 */
  heal(): void;
  /** 数据全丢（键空间清空，但不改变可用性）。 */
  flush(): void;
  /** 键空间是否可用（未 break）。 */
  isBroken(): boolean;
  /** 列表长度（断言 queue:wake 条数）。 */
  listLength(key: string): number;
  /** 字符串键是否存在（断言租约）。 */
  hasKey(key: string): boolean;
  /** 已 PUBLISH 的帧。 */
  publishedFrames(): readonly string[];
  /** 当前字符串键清单（排查用）。 */
  stringKeys(): readonly string[];
}

/** 构造内存版 Redis 命令实现（语义按 Redis 对齐，够 queue/reconcile 用）。 */
export function createFakeRedisCommands(): FakeRedisCommands {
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

  return {
    async lpush(key, ...values) {
      guard();
      const list = lists.get(key) ?? [];
      // 与 Redis 一致：LPUSH a b c 逐个头部插入 → [c, b, a]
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
      if (strings.has(key)) return null; // NX 语义（TTL 由 heal/flush 控制，测试不依赖毫秒过期）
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
    isBroken: () => broken,
    listLength: (key) => lists.get(key)?.length ?? 0,
    hasKey: (key) => strings.has(key),
    publishedFrames: () => published,
    stringKeys: () => [...strings.keys()],
  };
}
