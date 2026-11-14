/**
 * 本机模型调用的资源租约**钩子**（审查 S-02）。
 *
 * 问题：租约原本申请在 `TaskExecutor.run` 外层，覆盖整个任务——档案抽取（≤200 章 × 40–100s）
 * 持租约数小时，其间所有单章生成排在同一张 FIFO 队列后面。资源真正的持有期是**单次模型调用**。
 *
 * 做法：把「要不要排队」下沉到网关层。`createGatewayFromConfig` 出来的每个网关在
 * `streamChat` 外面自动走这个钩子；服务端启动时把钩子接到资源调度器上（只有本机 baseUrl
 * 才真的排队，云端模型不排队）。
 *
 * 为什么用钩子而不是给网关加参数：网关构造点有十几处（章节/大纲/档案/巡检/记忆/查资料），
 * 逐处传 scheduler 既漏又吵；这里只有一个注入点，任何新网关自动生效。
 */
'use strict';

/** 单次本地模型调用的排队入口。 */
export interface LocalCallLeaseHook {
  /** 该 baseUrl 是否需要排队（本机回环地址才需要）。 */
  shouldLease(baseUrl: string): boolean;
  /** 取租约 → 执行 → 释放（含异常/流中断）。 */
  withLease<T>(input: { readonly scene: string; readonly modelName: string }, run: () => Promise<T>): Promise<T>;
}

let hook: LocalCallLeaseHook | null = null;

export function setLocalCallLeaseHook(next: LocalCallLeaseHook | null): void {
  hook = next;
}

export function getLocalCallLeaseHook(): LocalCallLeaseHook | null {
  return hook;
}

/** 网关内部使用：有钩子且该端点需要排队时包一层，否则直接执行。 */
export async function withLocalCallLease<T>(
  baseUrl: string,
  scene: string,
  modelName: string,
  run: () => Promise<T>,
): Promise<T> {
  const current = hook;
  if (current === null || !current.shouldLease(baseUrl)) return run();
  return current.withLease({ scene, modelName }, run);
}
