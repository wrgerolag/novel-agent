/**
 * 作品真删除的运行时契约（不连库）。
 *
 * 这一层用假 store 钉住三件事：校验在删之前、row_version 原样交给存储、
 * 删除事务给出的快照原样交给外部清理钩子。真正的级联删除由 storage 集成测试覆盖。
 */
import { describe, expect, it, vi } from 'vitest';

import type { AuthoringStore, WorkDeleteSnapshot } from '@novel/storage';

import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import { createAuthoringRuntime } from './runtime';

const SNAPSHOT: WorkDeleteSnapshot = {
  memoryFile: {
    fileId: 'file-remote-1',
    contentHash: 'h1',
    uploadedAt: '2026-11-14T00:00:00.000Z',
    status: 'active',
    orphanFileIds: ['file-orphan-2'],
  },
  memoryModelId: 'model-memory-1',
};

interface Harness {
  readonly runtime: ReturnType<typeof createAuthoringRuntime>;
  readonly deleteWork: ReturnType<typeof vi.fn>;
  readonly warn: ReturnType<typeof vi.fn>;
}

function setup(
  options: {
    readonly work?: unknown;
    readonly snapshot?: WorkDeleteSnapshot;
    readonly onWorkDeleted?: (workId: string, snapshot: WorkDeleteSnapshot) => Promise<void>;
  } = {},
): Harness {
  const deleteWork = vi.fn(async () => options.snapshot ?? SNAPSHOT);
  const warn = vi.fn();
  const store = {
    getWork: vi.fn(async () => (options.work === undefined ? { id: 'w1' } : options.work)),
    deleteWork,
  } as unknown as AuthoringStore;
  const logger = {
    debug() {},
    info() {},
    warn,
    error() {},
    child() {
      return logger;
    },
  } as unknown as Logger;
  const runtime = createAuthoringRuntime({
    config: {} as AppConfig,
    logger,
    pool: null,
    store,
    ...(options.onWorkDeleted === undefined ? {} : { onWorkDeleted: options.onWorkDeleted }),
  });
  return { runtime, deleteWork, warn };
}

describe('作品真删除（运行时契约）', () => {
  it('confirm 不是「删除」→ 400，且不碰存储', async () => {
    const { runtime, deleteWork } = setup();
    await expect(runtime.deleteWork('w1', '随便', 1)).rejects.toMatchObject({
      httpStatus: 400,
      code: 'E_VALIDATION',
    });
    expect(deleteWork).not.toHaveBeenCalled();
  });

  it('row_version 缺失 / 负数 / 小数 → 400，且不碰存储', async () => {
    const { runtime, deleteWork } = setup();
    for (const bad of [undefined, -1, 1.5, Number.NaN, '3']) {
      await expect(runtime.deleteWork('w1', '删除', bad as number)).rejects.toMatchObject({
        httpStatus: 400,
        code: 'E_VALIDATION',
      });
    }
    expect(deleteWork).not.toHaveBeenCalled();
  });

  it('作品不存在 → 404，不执行删除', async () => {
    const { runtime, deleteWork } = setup({ work: null });
    await expect(runtime.deleteWork('w1', '删除', 1)).rejects.toMatchObject({
      httpStatus: 404,
      code: 'E_NOT_FOUND',
    });
    expect(deleteWork).not.toHaveBeenCalled();
  });

  it('真删：row_version 原样交给存储，删除快照原样交给外部清理钩子', async () => {
    let received: WorkDeleteSnapshot | null = null;
    const { runtime, deleteWork } = setup({
      snapshot: SNAPSHOT,
      onWorkDeleted: async (_workId, snapshot) => {
        received = snapshot;
      },
    });
    await expect(runtime.deleteWork('w1', '删除', 7)).resolves.toEqual({ deleted: true });
    expect(deleteWork).toHaveBeenCalledTimes(1);
    expect(deleteWork).toHaveBeenCalledWith('w1', 7);
    expect(received).toEqual(SNAPSHOT);
  });

  it('无记忆文件 / 无记忆官型号时，快照仍完整下传（null 而不是缺字段）', async () => {
    const empty: WorkDeleteSnapshot = { memoryFile: null, memoryModelId: null };
    let received: WorkDeleteSnapshot | null = null;
    const { runtime } = setup({
      snapshot: empty,
      onWorkDeleted: async (_workId, snapshot) => {
        received = snapshot;
      },
    });
    await expect(runtime.deleteWork('w1', '删除', 0)).resolves.toEqual({ deleted: true });
    expect(received).toEqual(empty);
  });

  it('外部清理钩子失败不阻断删除，只记 warn', async () => {
    const { runtime, warn } = setup({
      onWorkDeleted: async () => {
        throw new Error('远端文件服务不可用');
      },
    });
    await expect(runtime.deleteWork('w1', '删除', 1)).resolves.toEqual({ deleted: true });
    expect(warn).toHaveBeenCalled();
  });
});
