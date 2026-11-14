/**
 * 任务级资源调度器（本地模型串行 + 显存让位的唯一入口）。
 *
 * 背景（两轮审查的共同结论）：本机只有一张显卡，而所有长任务都是「拿同一个本地主笔模型
 * 各说各话」——档案抽取、大纲候选、单章生成、批量连写可以同时在跑，互相把模型从显存里
 * 挤出来再挤回去。此前的处理是在档案抽取开头调一次 `parkOllamaEmbedding`，
 * 属于单点补丁：谁知道要加在哪、谁就去加一行，没人知道全局还有几处在抢。
 *
 * 这里把「谁在用本地模型」变成一个显式的资源租约：
 * - `local_writer` 同一时刻只发一张租约（FIFO 排队，带等待时长与场景名），
 *   跨作品也不会再出现两条 35B 生成同时抢显存；
 * - 远程模型（BYOK 云端）不排队：没有本机资源争抢，排队只会白白增加时延；
 * - `yieldEmbedding` 是「把嵌入让出去」的唯一入口，调用方明确知道自己接下来不做召回时才用
 *   （档案抽取符合，单章生成不符合——每章都要召回，按章卸载会变成卸/载抖动）。
 *
 * 纯逻辑（排队、让位条件）与 IO（park 调用、时钟）分开：排队用假定时器单测，
 * 不需要真模型也不需要真 GPU。
 */
'use strict';

import { isLocalChatBaseUrl, setLocalCallLeaseHook } from '@novel/ai-engine';

export type ResourceKind = 'local_writer';

export interface ResourceLease {
  readonly kind: ResourceKind;
  readonly scene: string;
  readonly taskId: string | null;
  /** 从申请到拿到租约的等待毫秒数（0 = 没排队）。 */
  readonly waitedMs: number;
  release(): void;
}

export interface ResourceScheduler {
  acquire(
    kind: ResourceKind,
    meta: { readonly scene: string; readonly taskId?: string | null },
  ): Promise<ResourceLease>;
  /** 当前占用数 / 排队数（诊断与测试）。 */
  stats(): { readonly held: number; readonly queued: number };
  /** 让嵌入模型退出显存（唯一入口）；失败只回原因，绝不抛给业务。 */
  yieldEmbedding(scene: string): Promise<{ readonly parked: boolean; readonly note: string }>;
  /** 关停：清空排队并唤醒为拒绝，避免进程退出时挂着一堆 await。 */
  dispose(): void;
}

export interface ResourceSchedulerDeps {
  readonly parkEmbedding: () => Promise<{ readonly parked: boolean; readonly note: string }>;
  readonly onEvent?: (event: {
    readonly level: 'info' | 'warn';
    readonly message: string;
    readonly detail?: Record<string, unknown>;
  }) => void;
  readonly now?: () => number;
}

interface Waiter {
  readonly kind: ResourceKind;
  readonly scene: string;
  readonly taskId: string | null;
  readonly enqueuedAt: number;
  readonly resolve: (lease: ResourceLease) => void;
  readonly reject: (error: Error) => void;
}

export function createResourceScheduler(deps: ResourceSchedulerDeps): ResourceScheduler {
  const now = deps.now ?? Date.now;
  const held = new Map<ResourceKind, number>();
  const queues = new Map<ResourceKind, Waiter[]>();
  let disposed = false;

  const emit = (level: 'info' | 'warn', message: string, detail?: Record<string, unknown>): void => {
    deps.onEvent?.({ level, message, ...(detail === undefined ? {} : { detail }) });
  };

  const makeLease = (waiter: Waiter): ResourceLease => {
    let released = false;
    held.set(waiter.kind, (held.get(waiter.kind) ?? 0) + 1);
    return {
      kind: waiter.kind,
      scene: waiter.scene,
      taskId: waiter.taskId,
      waitedMs: now() - waiter.enqueuedAt,
      release: (): void => {
        if (released) return;
        released = true;
        held.set(waiter.kind, Math.max(0, (held.get(waiter.kind) ?? 1) - 1));
        drain(waiter.kind);
      },
    };
  };

  /** 释放后把队首放出去（只有真正空闲才唤醒，保证 writer 串行）。 */
  function drain(kind: ResourceKind): void {
    if ((held.get(kind) ?? 0) > 0) return;
    const queue = queues.get(kind);
    const next = queue?.shift();
    if (next === undefined) return;
    emit('info', '资源租约放行', { kind, scene: next.scene, waitedMs: now() - next.enqueuedAt });
    next.resolve(makeLease(next));
  }

  return {
    acquire(kind, meta) {
      if (disposed) return Promise.reject(new Error('资源调度器已关闭'));
      const waiter: Waiter = {
        kind,
        scene: meta.scene,
        taskId: meta.taskId ?? null,
        enqueuedAt: now(),
        // resolve/reject 由 Promise 构造器回填
        resolve: () => undefined,
        reject: () => undefined,
      };
      return new Promise<ResourceLease>((resolve, reject) => {
        const queued: Waiter = { ...waiter, resolve, reject };
        const busy = (held.get(kind) ?? 0) > 0;
        const queue = queues.get(kind) ?? [];
        if (!busy && queue.length === 0) {
          resolve(makeLease(queued));
          return;
        }
        queue.push(queued);
        queues.set(kind, queue);
        emit('info', '本地模型忙，任务排队', {
          kind,
          scene: queued.scene,
          queued: queue.length,
        });
      });
    },

    stats() {
      return {
        held: [...held.values()].reduce((sum, value) => sum + value, 0),
        queued: [...queues.values()].reduce((sum, queue) => sum + queue.length, 0),
      };
    },

    async yieldEmbedding(scene) {
      const result = await deps.parkEmbedding().catch((error: unknown) => ({
        parked: false,
        note: `让位调用失败：${error instanceof Error ? error.message : String(error)}`,
      }));
      emit(result.parked ? 'info' : 'warn', `显存让位（${scene}）：${result.note}`);
      return result;
    },

    dispose() {
      disposed = true;
      for (const [kind, queue] of queues) {
        for (const waiter of queue) {
          waiter.reject(new Error('资源调度器已关闭，任务未执行'));
        }
        queues.set(kind, []);
      }
    },
  };
}

/**
 * 进程级共享调度器（S-02 的配套修正）。
 *
 * 审查发现：章节运行时与 authoring 运行时**各自 new 了一个调度器**，而调度器的状态
 * （held/queues）是实例内的——「同一刻只放一条进模型」这条承诺在两个实例之间根本不成立：
 * 一条档案抽取 + 一条单章生成会同时进模型，正是显存被挤掉的场景。
 *
 * 现在全局只有一个实例；让位实现（parkEmbedding）由先构造的运行时注册，
 * 后构造的复用同一实例。测试仍可用 `createResourceScheduler` 造独立实例。
 */
let sharedScheduler: ResourceScheduler | null = null;
let parkProvider: (() => Promise<{ readonly parked: boolean; readonly note: string }>) | null = null;

export function setEmbeddingParkProvider(
  provider: () => Promise<{ readonly parked: boolean; readonly note: string }>,
): void {
  parkProvider = provider;
}

export function getSharedResourceScheduler(): ResourceScheduler {
  if (sharedScheduler === null) {
    sharedScheduler = createResourceScheduler({
      parkEmbedding: async () => {
        if (parkProvider === null) return { parked: false, note: '未注册让位实现' };
        return parkProvider();
      },
    });
  }
  return sharedScheduler;
}

/** 测试用：丢弃共享实例。 */
export function resetSharedResourceScheduler(): void {
  sharedScheduler?.dispose();
  sharedScheduler = null;
  parkProvider = null;
}

/**
 * 把 `local_writer` 租约挂到模型网关的调用钩子上（S-02）。
 *
 * 为什么放在这里而不是各运行时里：租约要覆盖**每一次**本地模型调用（档案抽取、大纲候选、
 * 单章生成、修订、巡检…），而构造网关的地方有十几处。逐个传调度器既漏又吵，所以在
 * 网关的单一注入点上装一次钩子；两个运行时都调本函数（重复安装幂等，后装覆盖前装）。
 *
 * 远程模型不排队：`shouldLease` 只对回环/内网 baseUrl 返回 true，云端 BYOK 直接放行。
 */
export function installLocalWriterLeaseHook(): void {
  setLocalCallLeaseHook({
    shouldLease: isLocalChatBaseUrl,
    withLease: async (meta, run) => {
      const lease = await getSharedResourceScheduler().acquire('local_writer', {
        scene: meta.scene,
      });
      try {
        return await run();
      } finally {
        lease.release();
      }
    },
  });
}
