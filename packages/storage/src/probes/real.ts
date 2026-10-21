/**
 * 真实 seam 默认实现（生产路径）。
 *
 * FakeDiskProbe / FakeClock / MemoryVault / FetchStub / SseRecorder / FakeDbProbe /
 * RedisStub 等替身由 S1-QA-06 提供，经 probes/registry.ts 注入。
 */
'use strict';

import { statfs } from 'node:fs/promises';
import type {
  Clock,
  DiskProbe,
  FetchStub,
  KeyVault,
  SseFrame,
  SseRecorder,
} from './types';

/** 真实磁盘探针：fs.statfs 取剩余字节；write 委托 fs.writeFile。 */
export const realDiskProbe: DiskProbe = {
  async freeBytes(path: string): Promise<number> {
    const stats = await statfs(path);
    return stats.bsize * stats.bavail;
  },
  async write(path: string, data: Uint8Array): Promise<void> {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, data);
  },
};

/** 真实时钟（Date）。 */
export const realClock: Clock = {
  now(): Date {
    return new Date();
  },
  today(): string {
    return new Date().toISOString().slice(0, 10);
  },
  advance(): void {
    // 真实时钟不可推进；仅替身可实现。
  },
};

/**
 * 未初始化的 KeyVault 占位（ADR-13 的真实实现 OsKeychainVault /
 * EncryptedFileVault 由 S1-DATA-0x 落地；/doctor 的 key 项在此之前报 missing）。
 */
export const unconfiguredKeyVault: KeyVault = {
  async status() {
    return { initialized: false, providers: [], decryptable: false };
  },
  async has(): Promise<boolean> {
    return false;
  },
  async get(): Promise<string | null> {
    return null;
  },
  async set(): Promise<void> {
    throw new Error('KeyVault 未初始化：请使用 EncryptedFileVault 或 MemoryVault');
  },
  async delete(): Promise<void> {
    // 未初始化时无可删除内容。
  },
};

/** 真实网络 seam：原生 fetch 透传。 */
export const realFetchStub: FetchStub = {
  fetch(input, init) {
    return globalThis.fetch(input, init);
  },
};

/** 真实流式 seam：进程内存环形记录（容量有上限，防内存泄漏）。 */
export function createRealSseRecorder(capacity = 2048): SseRecorder {
  const buffer: SseFrame[] = [];
  return {
    record(frame: SseFrame): void {
      buffer.push(frame);
      if (buffer.length > capacity) buffer.shift();
    },
    frames(): readonly SseFrame[] {
      return [...buffer];
    },
    replay(afterId?: string): readonly SseFrame[] {
      if (afterId === undefined) return [...buffer];
      const idx = buffer.findIndex((f) => f.id === afterId);
      return idx < 0 ? [...buffer] : buffer.slice(idx + 1);
    },
  };
}
