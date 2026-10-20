/**
 * seam 注册表门禁（§3.4：生产模式替身路径不可达，NOVEL_TEST_PROBE=1 才可注入）。
 * 8 个替身实现归 S1-QA-06；此处锁定注入机制本身。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearSeams,
  getOverride,
  isProbeMode,
  seam,
  setSeam,
} from './registry';
import type { DbProbe } from './types';

const PROBE_ENV = 'NOVEL_TEST_PROBE';

afterEach(() => {
  if (process.env[PROBE_ENV] === '1') clearSeams();
  delete process.env[PROBE_ENV];
});

describe('setSeam 门禁', () => {
  it('生产模式（未设 NOVEL_TEST_PROBE）注册即抛错', () => {
    expect(isProbeMode()).toBe(false);
    expect(() => setSeam('db', {} as DbProbe)).toThrow(/NOVEL_TEST_PROBE=1/);
  });

  it('probe 模式可注入并可取出', () => {
    process.env[PROBE_ENV] = '1';
    const fake: DbProbe = {
      ping: async () => ({ ok: true, roundTripMs: 1 }),
      serverVersion: async () => '16.10',
      listenAddresses: async () => ['127.0.0.1'],
      extensions: async () => [{ name: 'vector', version: '0.8.0' }],
      connectionCount: async () => 0,
    };
    setSeam('db', fake);
    expect(getOverride<DbProbe>('db')).toBe(fake);
    expect(isProbeMode()).toBe(true);
    // seam() 有替身用替身
    expect(seam('db', {} as DbProbe)).toBe(fake);
    // 未注册的 seam 回落到真实实现
    const real = { ping: async () => ({ ok: false }) };
    expect(seam('redis', real)).toBe(real);
  });

  it('probe 模式外 clearSeams 同样抛错', () => {
    expect(() => clearSeams()).toThrow(/NOVEL_TEST_PROBE=1/);
  });
});
