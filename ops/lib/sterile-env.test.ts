/**
 * 出包自足性检查的两个纯函数：PATH 收窄形态 + 「二进制跑不起来」的判定。
 * 定这份的原因见模块注释（开发机 PATH 借到系统 DLL ⇒ 校验绿、双击挂）。
 */
import { describe, expect, it } from 'vitest';
import { isBinaryUnusable, withSterilePath } from './sterile-env';

describe('withSterilePath', () => {
  it('PATH 只剩系统目录，其它变量原样保留', () => {
    const env = withSterilePath({
      PATH: 'C:\\Windows\\System32;C:\\Program Files\\PostgreSQL\\16\\bin;D:\\Git\\bin',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      PGUSER: 'postgres',
    });
    expect(env.PATH).toBe('C:\\Windows\\System32;C:\\Windows');
    // 只改 PATH：initdb/postgres 还要读 TEMP、SystemRoot，全清空会假失败
    expect(env.TEMP).toBe('C:\\Temp');
    expect(env.PGUSER).toBe('postgres');
  });

  it('没有 SystemRoot 时回落 C:\\Windows，且绝不把 PostgreSQL 的 bin 留在 PATH 上', () => {
    const env = withSterilePath({ PATH: 'C:\\Program Files\\PostgreSQL\\16\\bin' });
    expect(env.PATH).toBe('C:\\Windows\\System32;C:\\Windows');
    expect(env.PATH).not.toMatch(/PostgreSQL/iu);
  });
});

describe('isBinaryUnusable', () => {
  it('0xC0000135（stderr 全空）与 ENOENT 都算二进制不可用', () => {
    expect(isBinaryUnusable({ code: 3221225781, stderr: '', message: 'Command failed: psql.exe' })).toBe(true);
    expect(isBinaryUnusable({ code: 'ENOENT' })).toBe(true);
    expect(isBinaryUnusable({ stderr: 'error while loading shared libraries: libpq.dll' })).toBe(true);
  });

  it('普通非零退出不是二进制问题（别把 psql 的正常报错也判成散架）', () => {
    expect(isBinaryUnusable({ code: 2, stderr: 'FATAL: password authentication failed' })).toBe(false);
    expect(isBinaryUnusable(null)).toBe(false);
  });
});
