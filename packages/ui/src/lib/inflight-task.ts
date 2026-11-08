/**
 * 「切页不丢进度」的公共口径（纯逻辑，好测）。
 *
 * 为什么需要它：面板里的 `busy` 是组件内 `useState`，作者切到别的页面组件就卸载，
 * 回来时新实例默认 `busy=false`——服务端的任务其实还在跑，按钮却从「生成中」变回「生成」。
 * 更糟的是失败也只让按钮恢复可点，作者看到的永远是「我是不是把活打断了」。
 *
 * 两条腿：
 * 1. 在跑的任务登记在**模块作用域**（不随卸载消失），重新挂载即接回；
 * 2. 批次行带 `task_id`（迁移 0038 起服务端回填），**整页刷新**后也能接回。
 */
import { LIVE_TASK_STATUSES as SHARED_LIVE_TASK_STATUSES } from '@novel/shared-types';
import type { TaskView } from '../api/client';

/** 还会自己往前走的状态。`paused` 只有在带错误码时才算停住（见 `taskOutcome`）。 */
/**
 * 「还活着」的任务状态：唯一口径在 shared-types（服务端 prepareTask 互斥、
 * 存储层活跃守卫、界面角标/轮询/通知/客户端等待循环都读它）。这里只保留 Set 形态。
 */
export const LIVE_TASK_STATUSES: ReadonlySet<string> = new Set<string>(SHARED_LIVE_TASK_STATUSES);

export interface InflightEntry {
  readonly taskId: string;
  readonly startedAt: number;
}

const registry = new Map<string, InflightEntry>();

export function inflightKey(kind: string, workId: string, slot: string): string {
  return `${kind}:${workId}:${slot}`;
}

export function rememberInflight(key: string, taskId: string, now: number): void {
  registry.set(key, { taskId, startedAt: now });
}

export function getInflight(key: string): InflightEntry | null {
  return registry.get(key) ?? null;
}

export function forgetInflight(key: string): void {
  registry.delete(key);
}

/** 测试与卸载清理用：只清指定键，绝不清空别人的登记。 */
export function forgetInflightIfMatches(key: string, taskId: string): void {
  if (registry.get(key)?.taskId === taskId) registry.delete(key);
}

export interface AttachableBatch {
  readonly taskId: string | null;
  readonly status: string;
  readonly candidates: readonly unknown[];
}

/**
 * 已经判定结束（失败/完成）的任务：批次行上还挂着它的 `task_id`，但**不能再点亮成「生成中」**。
 *
 * 为什么需要：单元失败的任务会被置成 `paused + 错误码`，批次仍是 `proposed / 0 候选`，
 * 于是 `attachableTaskId` 每次轮询到「停住」后清掉登记，effect 立刻按批次又把它接回来——
 * 界面永久停在「生成中」，按钮被 `disabled={generating}` 锁死，作者连重试都点不了
 * （2026-11-03 实踩：三个候选全 `fetch failed` 后卡了 47 分钟）。
 *
 * 只放内存不够：整页刷新/重启后又会接回来闪一次。所以落到 localStorage，键按「哪一格」存；
 * 重新发起生成（`attach`）时由 `clearSettled` 清掉。
 */
const SETTLED_PREFIX = 'novel:settled-task:';
const settledInMemory = new Map<string, string>();

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // 隐私模式/被禁用的 localStorage 会直接抛
  }
}

/** 记下「这一格的这个任务已经结束」，之后不再把它当成在跑。 */
export function markSettled(key: string, taskId: string): void {
  settledInMemory.set(key, taskId);
  try {
    storage()?.setItem(`${SETTLED_PREFIX}${key}`, taskId);
  } catch {
    // 配额满/被禁用：内存登记仍生效，只是重启后会再闪一次
  }
}

export function settledTaskId(key: string): string | null {
  const cached = settledInMemory.get(key);
  if (cached !== undefined) return cached;
  try {
    const stored = storage()?.getItem(`${SETTLED_PREFIX}${key}`) ?? null;
    if (stored !== null) settledInMemory.set(key, stored);
    return stored;
  } catch {
    return null;
  }
}

export function clearSettled(key: string): void {
  settledInMemory.delete(key);
  try {
    storage()?.removeItem(`${SETTLED_PREFIX}${key}`);
  } catch {
    // 同上：清不掉也只是多记一条
  }
}

/**
 * 面板该盯哪个任务：内存登记优先；否则用批次上的 `task_id`
 * ——但只在「还没有候选、批次未被采用、且这个任务还没被判过结束」时，
 * 否则会把已完成/已失败的历史批次又点亮成生成中。
 */
export function attachableTaskId(
  batch: AttachableBatch | null,
  inflight: InflightEntry | null,
  settled: string | null = null,
): string | null {
  if (inflight !== null) return inflight.taskId;
  if (batch === null) return null;
  if (batch.taskId === null || batch.status !== 'proposed' || batch.candidates.length > 0) return null;
  if (settled !== null && settled === batch.taskId) return null;
  return batch.taskId;
}

export type TaskOutcome =
  | { readonly kind: 'live' }
  | { readonly kind: 'done' }
  /** 停住了：带原因，界面必须把原因显示出来，不能只把按钮恢复可点。 */
  | { readonly kind: 'stopped'; readonly reason: string };

/** 「全部失败：稳健商业向：模型 glm-5.3 正文为空…」这类细节要能露出来，长度截到 240 字。 */
export function taskFailureText(task: Pick<TaskView, 'status' | 'errorCode' | 'errorMessageJson'>): string {
  const detail = task.errorMessageJson;
  const inner =
    typeof detail === 'object' && detail !== null ? (detail as Record<string, unknown>)['failureReason'] : undefined;
  const text =
    typeof inner === 'string' && inner.trim() !== ''
      ? inner.trim()
      : typeof task.errorCode === 'string' && task.errorCode !== ''
        ? task.errorCode
        : `任务${task.status}`;
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

export function taskOutcome(
  task: Pick<TaskView, 'status' | 'errorCode' | 'errorMessageJson'>,
): TaskOutcome {
  if (task.status === 'completed') return { kind: 'done' };
  // 单元失败的任务会被引擎置成 paused + 错误码：那是失败，不是「作者暂停了」。
  const pausedWithFailure =
    task.status === 'paused' && typeof task.errorCode === 'string' && task.errorCode !== '';
  if (pausedWithFailure) return { kind: 'stopped', reason: taskFailureText(task) };
  if (task.status === 'cancelled' || task.status === 'canceled' || task.status === 'failed') {
    return { kind: 'stopped', reason: taskFailureText(task) };
  }
  if (LIVE_TASK_STATUSES.has(task.status)) return { kind: 'live' };
  return { kind: 'stopped', reason: taskFailureText(task) };
}

/** 「queued/running 时的一行进度」；没有分母就不报分母。 */
export function taskProgressLine(task: Pick<TaskView, 'status' | 'doneUnits' | 'totalUnits'>): string {
  const done = Number.isFinite(task.doneUnits) ? task.doneUnits : 0;
  const total = Number.isFinite(task.totalUnits) ? task.totalUnits : 0;
  const units = total > 0 ? `${String(done)}/${String(total)} 步` : `${String(done)} 步`;
  return task.status === 'queued' ? `排队中 · ${units}` : `生成中 · ${units}`;
}
