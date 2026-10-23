/**
 * S3-APP-01 ④：三类首启故障必须各有文案与可恢复路径。
 * 用例的输入用的是 `supervisor` **实际抛出的原文**，不是自造的样例串——
 * 这样 supervisor 改了文案而分类没跟上时，这里会直接变红。
 */
import { describe, expect, it } from 'vitest';

import {
  FIRST_LAUNCH_MIN_FREE_BYTES,
  assertFreeSpaceForInit,
  classifyStartupError,
  freeBytesFromStatfs,
} from './startup-fault';

const MB = 1024 * 1024;

describe('首启故障分类（S3-APP-01 ④）', () => {
  it('端口阶梯耗尽：命中 supervisor 原文，给出释放端口的恢复路径', () => {
    const fault = classifyStartupError(new Error('端口阶梯耗尽：pg 5433-5437、redis 6380-6384（请释放端口后重试）'));
    expect(fault.kind).toBe('port_exhausted');
    expect(fault.title).toContain('端口');
    expect(fault.recovery).toContain('重试启动');
  });

  it('磁盘写满：initdb 子进程报错被包装成「启动子进程失败」时仍归入磁盘，而不是超时', () => {
    const fault = classifyStartupError(
      new Error('启动子进程失败：Command failed: initdb.exe｜initdb: data directory created, No space left on device'),
    );
    expect(fault.kind).toBe('disk_full');
    expect(fault.title).toContain('磁盘空间不足');
    expect(fault.recovery).toContain('数据目录');
  });

  it('错误码 ENOSPC 直接判定为磁盘故障', () => {
    const error = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    expect(classifyStartupError(error).kind).toBe('disk_full');
  });

  it('pg_ctl 与 Redis 未就绪都归入超时档', () => {
    expect(classifyStartupError(new Error('pg_ctl 超时（-D data/pg -w start）')).kind).toBe('init_timeout');
    expect(classifyStartupError(new Error('Redis 在 60000ms 内未就绪')).kind).toBe('init_timeout');
  });

  it('未归类错误保留原始信息，且不给出空文案', () => {
    const fault = classifyStartupError(new Error('pg_isready 未接受连接：no response'));
    expect(['unknown', 'init_timeout']).toContain(fault.kind);
    expect(fault.detail).toContain('pg_isready');
    for (const item of [
      classifyStartupError(new Error('端口阶梯耗尽：pg 5433')),
      classifyStartupError(Object.assign(new Error('x'), { code: 'ENOSPC' })),
      classifyStartupError(new Error('pg_ctl 超时（start）')),
      fault,
    ]) {
      expect(item.title.length).toBeGreaterThan(0);
      expect(item.recovery.length).toBeGreaterThan(0);
    }
  });

  it('空间下限判定：够则放行，不足则抛 ENOSPC 且信息带实际余量', () => {
    expect(() =>
      assertFreeSpaceForInit({ dir: 'C:/data', freeBytes: FIRST_LAUNCH_MIN_FREE_BYTES + 1 * MB }),
    ).not.toThrow();
    expect(() => assertFreeSpaceForInit({ dir: 'C:/data', freeBytes: 100 * MB })).toThrow(/磁盘空间不足/u);
    try {
      assertFreeSpaceForInit({ dir: 'C:/data', freeBytes: 100 * MB });
      throw new Error('上面的断言失效了');
    } catch (error) {
      expect((error as Error & { code?: string }).code).toBe('ENOSPC');
      expect((error as Error).message).toContain('100 MB');
    }
  });

  it('statfs 换算：可用块数 × 块字节数，且 number 与 bigint 同值', () => {
    expect(freeBytesFromStatfs({ bsize: 4096, bavail: 26979292 })).toBe(26979292 * 4096);
    expect(freeBytesFromStatfs({ bsize: 4096n, bavail: 26979292n })).toBe(26979292 * 4096);
  });
});
