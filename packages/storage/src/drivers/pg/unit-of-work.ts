/**
 * UnitOfWork（ADR-12 / §9.2：唯一的事务抽象）。
 *
 * 三条不可妥协的语义：
 * 1. **同一 client**：`run(fn)` 里所有语句共享一个连接（章边界 5 条语句必须如此）；
 * 2. **必然 release**：成功、抛错、连接被服务端杀掉（EX-22）都走 finally，连接不回池前不会被占死；
 * 3. **磁盘闸门在事务内**：`ensureDiskCapacity()` 失败 → 抛 `DiskFullError` → 外层 ROLLBACK，
 *    保证「磁盘满不产生半成品版本」（EX-13 / 验收③）。
 *
 * 纪律：业务层禁止裸 `BEGIN`；长事务禁止跨模型调用（§9.2 事务边界），本实现不做拦截，
 * 由 code review + 单章 P95 门禁兜底。
 */
'use strict';

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { seam } from '../../probes/registry';
import { realDiskProbe } from '../../probes/real';
import type { DiskProbe } from '../../probes/types';
import { DiskFullError } from '../../repository/errors';
import type { TxContext, UnitOfWork } from '../../repository/ports';
import { createExecutor } from './executor';

/** 闸门探针文件名（固定单文件，反复覆盖，不留垃圾）。 */
const WRITE_PROBE = '.write-probe';

export interface PgUnitOfWorkOptions {
  /** 数据目录（闸门探测 `{dataDir}/tmp`）。 */
  readonly dataDir: string;
  /** 磁盘探针（默认取 seam，测试可注入 FakeDiskProbe）。 */
  readonly disk?: DiskProbe;
}

/** 构造 UnitOfWork。 */
export function createPgUnitOfWork(pool: Pool, options: PgUnitOfWorkOptions): UnitOfWork {
  const disk = options.disk ?? seam<DiskProbe>('disk', realDiskProbe);
  const tmpDir = join(options.dataDir, 'tmp');

  /**
   * 磁盘闸门：先看剩余空间，再做一次真实写入探针（statfs 说够 ≠ 卷可写：
   * Windows 上只读卷 / 配额耗尽 / 杀软锁文件都会让写入失败而 freeBytes 正常）。
   */
  async function ensureDiskCapacity(bytes: number): Promise<void> {
    // 目录不存在时 statfs 会 ENOENT（首次启动 / 测试用临时目录），先建目录再探测
    await mkdir(tmpDir, { recursive: true });

    let free: number | null = null;
    try {
      free = await disk.freeBytes(tmpDir);
    } catch (error) {
      throw new DiskFullError(bytes, null, `剩余空间读取失败：${(error as Error).message}`);
    }
    if (free < bytes) throw new DiskFullError(bytes, free);

    try {
      await disk.write(join(tmpDir, WRITE_PROBE), new Uint8Array([0]));
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'EIO';
      throw new DiskFullError(bytes, free, `写入探针失败 ${code}：${(error as Error).message}`);
    }
  }

  return {
    async run<T>(fn: (tx: TxContext) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: TxContext = {
          executor: createExecutor(client),
          ensureDiskCapacity,
        };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        // ROLLBACK 自身失败（连接已断）不应掩盖原始错误
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
