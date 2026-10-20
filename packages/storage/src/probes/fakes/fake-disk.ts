/**
 * FakeDiskProbe —— 磁盘 seam 替身（S1-QA-06；支撑 EX-13 磁盘满、
 * DATA-02 整章事务回滚、备份空间检查）。
 *
 * 能力：
 * - `setFreeBytes(n)`：把剩余空间设成任意值（0 = 磁盘满）
 * - `failNextWrite(code)`：下一次写入抛 ENOSPC / EACCES（只影响一次）
 */
'use strict';

import type { DiskProbe } from '../types';

export type DiskWriteErrorCode = 'ENOSPC' | 'EACCES' | 'EIO';

export class FakeDiskProbe implements DiskProbe {
  private freeBytesValue: number | null;
  private pendingWriteError: DiskWriteErrorCode | null = null;
  private writes = 0;

  constructor(initialFreeBytes: number | null = 1024 ** 3) {
    this.freeBytesValue = initialFreeBytes;
  }

  /** 设置剩余空间（null = 读取失败）。 */
  setFreeBytes(bytes: number | null): void {
    this.freeBytesValue = bytes;
  }

  /** 下一次写入抛指定错误码（一次性）。 */
  failNextWrite(code: DiskWriteErrorCode = 'ENOSPC'): void {
    this.pendingWriteError = code;
  }

  /** 已成功写入次数（断言事务回滚后无落盘）。 */
  writeCount(): number {
    return this.writes;
  }

  async freeBytes(path: string): Promise<number> {
    void path;
    if (this.freeBytesValue === null) {
      throw new Error('FakeDiskProbe：剩余空间读取失败（模拟 statfs 错误）');
    }
    return this.freeBytesValue;
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    void path;
    void data;
    if (this.pendingWriteError !== null) {
      const code = this.pendingWriteError;
      this.pendingWriteError = null;
      const error = new Error(`FakeDiskProbe：写入失败（模拟 ${code}）`);
      (error as Error & { code?: string }).code = code;
      throw error;
    }
    this.writes += 1;
  }
}
