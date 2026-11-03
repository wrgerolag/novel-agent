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
import type { TaskView } from '../api/client';

/** 还会自己往前走的状态。`paused` 只有在带错误码时才算停住（见 `taskOutcome`）。 */
export const LIVE_TASK_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'paused']);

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
 * 面板该盯哪个任务：内存登记优先；否则用批次上的 `task_id`
 * ——但只在「还没有候选、批次未被采用」时，否则会把已完成的历史批次又点亮成生成中。
 */
export function attachableTaskId(batch: AttachableBatch | null, inflight: InflightEntry | null): string | null {
  if (inflight !== null) return inflight.taskId;
  if (batch === null) return null;
  if (batch.taskId === null || batch.status !== 'proposed' || batch.candidates.length > 0) return null;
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
