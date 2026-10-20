/**
 * S1-QA-06 替身验收单测：8 个替身各 1 成功 + 1 失败用例，
 * 外加「probe 模式可注入 / 生产模式不可达」与错误码映射。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mapPgErrorCause } from '../../drivers/pg/probe';
import { clearSeams, seam, setSeam } from '../registry';
import type { SeamName } from '../types';
import { FakeClock } from './fake-clock';
import { FakeDbProbe } from './fake-db-probe';
import { FakeDiskProbe } from './fake-disk';
import { FakeSseRecorder } from './fake-sse-recorder';
import { MemoryVault } from './memory-vault';
import { RedisStub } from './redis-stub';
import { ScriptedFetch } from './scripted-fetch';

const PROBE_ENV = 'NOVEL_TEST_PROBE';

describe('FakeDiskProbe（EX-13 磁盘满）', () => {
  it('成功：可读剩余空间、可写入并计数', async () => {
    const disk = new FakeDiskProbe(0);
    expect(await disk.freeBytes('/data')).toBe(0);
    await disk.write('/data/a.bin', new Uint8Array([1]));
    expect(disk.writeCount()).toBe(1);
  });

  it('失败：failNextWrite 抛 ENOSPC 且只影响一次', async () => {
    const disk = new FakeDiskProbe();
    disk.failNextWrite('ENOSPC');
    await expect(disk.write('/data/a.bin', new Uint8Array([1]))).rejects.toMatchObject({ code: 'ENOSPC' });
    await disk.write('/data/a.bin', new Uint8Array([1])); // 第二次恢复
    expect(disk.writeCount()).toBe(1);
  });
});

describe('FakeClock（备份 7 份 FIFO / 预算窗口）', () => {
  it('成功：advanceDays 推进日期', () => {
    const clock = new FakeClock('2026-01-01T00:00:00.000Z');
    expect(clock.today()).toBe('2026-01-01');
    clock.advanceDays(7);
    expect(clock.today()).toBe('2026-01-08');
  });

  it('失败：非法起始日期给出 Invalid Date（不静默成功）', () => {
    const clock = new FakeClock('not-a-date');
    expect(Number.isNaN(clock.now().getTime())).toBe(true);
  });
});

describe('MemoryVault（EX-05 / CI 无 DPAPI）', () => {
  it('成功：登记 provider 后 status 为已初始化', async () => {
    const vault = new MemoryVault();
    vault.add('deepseek');
    await expect(vault.status()).resolves.toEqual({
      initialized: true,
      providers: ['deepseek'],
      decryptable: true,
    });
    await expect(vault.has('deepseek')).resolves.toBe(true);
  });

  it('失败：密文不可解密时 status.decryptable=false', async () => {
    const vault = new MemoryVault();
    vault.add('qwen');
    vault.setDecryptable(false);
    expect((await vault.status()).decryptable).toBe(false);
  });
});

describe('ScriptedFetch（EX-04/06：502 / 429 / 超时 / 截断）', () => {
  it('成功：剧本化 200 与调用计数', async () => {
    const fetchStub = new ScriptedFetch();
    fetchStub.pushJson({ ok: true });
    const response = await fetchStub.fetch('https://example.test/v1/chat');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(fetchStub.calls()).toBe(1);
    expect(fetchStub.lastRequestUrl()).toBe('https://example.test/v1/chat');
  });

  it('失败：超时抛错、429 可识别、截断时读流报错', async () => {
    const timeoutStub = new ScriptedFetch();
    timeoutStub.pushTimeout(5);
    await expect(timeoutStub.fetch('https://example.test')).rejects.toThrow(/fetch failed/);

    const rateLimitStub = new ScriptedFetch();
    rateLimitStub.pushRateLimit();
    expect((await rateLimitStub.fetch('https://example.test')).status).toBe(429);

    const truncatedStub = new ScriptedFetch();
    truncatedStub.pushTruncated('{"a":1,"b":2}', 5);
    const truncated = await truncatedStub.fetch('https://example.test');
    await expect(truncated.text()).rejects.toThrow(/截断/);
  });

  it('失败：剧本耗尽时明确报错（不静默返回空）', async () => {
    const fetchStub = new ScriptedFetch();
    await expect(fetchStub.fetch('https://example.test')).rejects.toThrow(/剧本已耗尽/);
  });
});

describe('FakeSseRecorder（帧序快照 / Last-Event-ID 重放）', () => {
  it('成功：replay(afterId) 只返回其后帧', () => {
    const recorder = new FakeSseRecorder();
    recorder.record({ id: '1', event: 'token', data: 'a' });
    recorder.record({ id: '2', event: 'token', data: 'b' });
    recorder.record({ id: '3', event: 'done', data: '{}' });
    expect(recorder.frames()).toHaveLength(3);
    expect(recorder.replay('2').map((f) => f.id)).toEqual(['3']);
    expect(recorder.replay().map((f) => f.id)).toEqual(['1', '2', '3']);
  });

  it('失败：dropNext 模拟丢帧后帧数减少', () => {
    const recorder = new FakeSseRecorder();
    recorder.dropNext(1);
    recorder.record({ id: '1', event: 'token', data: 'lost' });
    recorder.record({ id: '2', event: 'token', data: 'kept' });
    expect(recorder.frames().map((f) => f.id)).toEqual(['2']);
  });
});

describe('FakeDbProbe（EX-22 / 连接池耗尽）', () => {
  it('成功：可配置 listenAddresses / extensions / connections 供 /doctor 判据', async () => {
    const db = new FakeDbProbe();
    db.setListenAddresses(['*']);
    db.setConnectionCount(23);
    await expect(db.ping(2000)).resolves.toMatchObject({ ok: true });
    expect(await db.listenAddresses()).toEqual(['*']);
    expect(await db.connectionCount()).toBe(23);
    expect((await db.extensions()).map((e) => e.name)).toContain('vector');
  });

  it('失败：failNext 只影响下一次并给出指定 cause', async () => {
    const db = new FakeDbProbe();
    db.failNext('pool_exhausted');
    expect(await db.ping(2000)).toMatchObject({ ok: false, cause: 'pool_exhausted' });
    expect(await db.ping(2000)).toMatchObject({ ok: true });
  });

  it('PG 错误码映射：ECONNREFUSED / 57P01 / 53300 / 3D000 / 28P01', () => {
    expect(mapPgErrorCause({ code: 'ECONNREFUSED' })).toBe('connect_failed');
    expect(mapPgErrorCause({ code: '57P01' })).toBe('admin_shutdown');
    expect(mapPgErrorCause({ code: '53300' })).toBe('pool_exhausted');
    expect(mapPgErrorCause({ code: '3D000' })).toBe('database_missing');
    expect(mapPgErrorCause({ code: '28P01' })).toBe('auth_failed');
    expect(mapPgErrorCause(new Error('boom'))).toBe('unknown');
  });
});

describe('RedisStub（EX-23/24：四档可中途切换）', () => {
  it('成功：dropped_broadcast 档 ping 正常但 broadcast 丢帧', async () => {
    const redis = new RedisStub('dropped_broadcast');
    await expect(redis.ping(500)).resolves.toMatchObject({ ok: true });
    expect(redis.broadcast('frame-1')).toBe(false);
    expect(redis.broadcastCount()).toBe(1);
  });

  it('失败：down 档 ping 报 connect_failed、AOF 查询抛错；中途切档生效', async () => {
    const redis = new RedisStub('down');
    expect(await redis.ping(500)).toMatchObject({ ok: false, cause: 'connect_failed' });
    await expect(redis.aofEnabled()).rejects.toThrow(/连不上/);

    redis.setMode('empty');
    await expect(redis.aofEnabled()).resolves.toBe(false); // 空响应不能确认 AOF

    redis.setMode('command_error');
    await expect(redis.aofEnabled()).rejects.toThrow(/执行失败/);
    expect(redis.switches()).toBe(2);
  });
});

describe('probe 模式门禁（架构 §3.4：生产模式替身不可达）', () => {
  const SEAMS: readonly SeamName[] = ['disk', 'clock', 'keyvault', 'fetch', 'sse', 'db', 'redis'];

  beforeEach(() => {
    process.env[PROBE_ENV] = '1';
  });
  afterEach(() => {
    clearSeams();
    delete process.env[PROBE_ENV];
  });

  it('成功：NOVEL_TEST_PROBE=1 时 7 个 seam 均可注入且 seam() 优先返回替身', () => {
    const impl = {
      disk: new FakeDiskProbe(),
      clock: new FakeClock(),
      keyvault: new MemoryVault(),
      fetch: new ScriptedFetch(),
      sse: new FakeSseRecorder(),
      db: new FakeDbProbe(),
      redis: new RedisStub('empty'),
    } as const;
    for (const name of SEAMS) {
      setSeam(name, impl[name]);
      expect(seam(name, { fallback: true })).toBe(impl[name]);
    }
  });
});

describe('生产模式门禁（未设 NOVEL_TEST_PROBE → 直接抛错）', () => {
  it('失败：7 个 seam 的 setSeam 全部抛错', () => {
    delete process.env[PROBE_ENV];
    for (const name of ['disk', 'clock', 'keyvault', 'fetch', 'sse', 'db', 'redis'] as const) {
      expect(() => setSeam(name, {})).toThrow(/NOVEL_TEST_PROBE=1/);
    }
  });
});
