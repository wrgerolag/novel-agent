/**
 * EX-22 的池级守卫（架构 §10「捕获层 = DbProbe.ping() + **全局 `pool.on('error')`** + 路由层错误映射」）。
 *
 * 这条监听此前并不存在：服务端杀掉空闲连接（重启 `postgresql-x64-16`、`pg_terminate_backend`、
 * `pg_restore --clean`）后 `pg` 在池上 emit `error`，**无监听即 uncaughtException**，
 * 而 EX-22 要求的是「503 只读降级、进程不退出」。本测试不建连接（Pool 构造是惰性的）。
 */
import { Client, Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { createPgPool, NOVEL_APPLICATION_NAME } from './pool';

const DUMMY_URL = 'postgres://postgres:postgres@127.0.0.1:5433/novel_agent_test_poolguard';

describe('createPgPool 的 EX-22 守卫', () => {
  it('工厂构造的池必须带 error 监听（原生 Pool 没有，证明监听是工厂加的）', () => {
    const raw = new Pool({ connectionString: DUMMY_URL, application_name: NOVEL_APPLICATION_NAME });
    const guarded = createPgPool(DUMMY_URL);
    expect(raw.listenerCount('error')).toBe(0);
    expect(guarded.listenerCount('error')).toBe(1);
  });

  it('池 emit error 时回调收到同一条错误，且不向上抛成未捕获异常', () => {
    const seen: string[] = [];
    const pool = createPgPool(DUMMY_URL, 10, (error: Error) => seen.push(error.message));
    const boom = new Error('空闲连接被服务端杀掉');
    pool.emit('error', boom);
    expect(seen).toEqual([boom.message]);
  });

  it('未传回调时同样不崩：监听存在即吞掉事件', () => {
    const pool = createPgPool(DUMMY_URL);
    expect(() => {
      pool.emit('error', new Error('no handler expected'));
    }).not.toThrow();
  });

  it('已 checkout 的客户端也被挂上监听（idleListener 不覆盖这条路径）', () => {
    const seen: string[] = [];
    const pool = createPgPool(DUMMY_URL, 10, (error: Error) => seen.push(error.message));
    const client = new Client({ connectionString: DUMMY_URL });
    expect(client.listenerCount('error')).toBe(0);

    // 真实 pg 在客户端建立时 emit `connect`；这里用同一事件驱动工厂的挂接逻辑。
    pool.emit('connect', client);
    expect(client.listenerCount('error')).toBe(1);

    client.emit('error', new Error('事务进行中连接被杀'));
    expect(seen).toEqual(['事务进行中连接被杀']);
  });
});
