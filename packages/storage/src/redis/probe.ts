/**
 * RedisProbe（§3.4 Redis seam 的生产实现；ioredis）。
 *
 * 判据：PING（500ms 超时）+ INFO persistence 的 aof_enabled（AR-08：
 * cygwin Redis 必须确认 AOF 真开着，否则「Redis 数据丢失」无兜底）。
 *
 * 注意：探测客户端必须挂 no-op 'error' 监听——ioredis 连接失败会发 'error'
 * 事件，无监听时 Node 直接打印 Unhandled error event（污染 JSON lines 日志）。
 */
'use strict';

import Redis from 'ioredis';
import type { RedisPingResult, RedisProbe } from '../probes/types';

function mapRedisError(error: unknown): RedisPingResult {
  const message = (error as Error).message ?? String(error);
  const errno = (error as { errno?: string } | null)?.errno;
  let cause: RedisPingResult['cause'] = 'unknown';
  if (
    errno === 'ECONNREFUSED' ||
    message.includes('ECONNREFUSED') ||
    message.includes('connect ECONNREFUSED')
  ) {
    cause = 'connect_failed';
  } else if (message.includes('timeout') || message.includes('Timeout') || message.includes('Command timed out')) {
    cause = 'timeout';
  } else if (message.includes('WRONGPASS') || message.includes('NOAUTH')) {
    cause = 'auth_failed';
  }
  return { ok: false, cause, message };
}

/** 建探测客户端（lazyConnect；一次性语义，探测后即断开）。 */
function createProbeClient(url: string, timeoutMs: number): Redis {
  const client = new Redis(url, {
    lazyConnect: true,
    connectTimeout: timeoutMs,
    commandTimeout: timeoutMs,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null, // 不自动重连，探测语义是一次性的
  });
  client.on('error', () => undefined); // 失败经 connect()/命令 Promise 返回，不打印
  return client;
}

/** 构造 RedisProbe（每次探测按需建连，探测后即断开，避免长连接副作用）。 */
export function createRedisProbe(url: string): RedisProbe {
  return {
    async ping(timeoutMs: number): Promise<RedisPingResult> {
      const client = createProbeClient(url, timeoutMs);
      // ioredis 的 connect() 拒绝原因可能是包装后的错误，'error' 事件里才是原始错误
      let lastError: unknown = null;
      client.on('error', (error: unknown) => {
        lastError = error;
      });
      const started = Date.now();
      try {
        await client.connect();
        const pong = await client.ping();
        if (pong !== 'PONG') {
          return { ok: false, cause: 'unknown', message: `unexpected PING reply: ${String(pong)}` };
        }
        return { ok: true, roundTripMs: Date.now() - started };
      } catch (error) {
        return mapRedisError(lastError ?? error);
      } finally {
        client.disconnect();
      }
    },
    async aofEnabled(): Promise<boolean> {
      const client = createProbeClient(url, 500);
      let lastError: unknown = null;
      client.on('error', (error: unknown) => {
        lastError = error;
      });
      try {
        await client.connect();
        const info = await client.info('persistence');
        return /aof_enabled:1/.test(info);
      } catch (error) {
        if (lastError !== null) throw lastError;
        throw error;
      } finally {
        client.disconnect();
      }
    },
  };
}
