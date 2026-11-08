/**
 * 档案抽取的进度读数与等待口径（纯逻辑，好测）。
 *
 * 本机主笔跑一本几百章的书，抽取是**分钟级到小时级**的后台任务；
 * 早先向导里写死「等 30 秒」，超时就在界面上打「档案抽取失败」——
 * 而服务端那条任务其实还在跑（实测 `archive_extract` 1/200 批、还在 ch3）。
 * 谎报失败会让人以为要重来，重来就是再吃一遍显存与钱，所以这里把三件事分开：
 * 跑完了 / 还在跑（可以继续等，也可以先跳过去）/ 真失败（带错误码）。
 */
'use strict';

import type { TaskView } from '../api/client';

export const ARCHIVE_POLL_MS = 1500;
/** 一次盯多久就交还给用户决定「继续等还是先跳过」；这不是任务的期限，任务在后台继续。 */
export const ARCHIVE_WATCH_MS = 90_000;

const DONE_STATUSES = new Set(['completed']);
const FAILED_STATUSES = new Set(['failed']);
/**
 * 取消是 `cancelled`（双 l，tasks.status_check 的口径）。
 * 早先这里写成 `canceled`（单 l），分支永远不命中：作者点了取消，向导会当成
 * 「还在跑」一直等到 90s 再交还，看起来像任务卡住了。
 */
const CANCELLED_STATUSES = new Set(['cancelled', 'canceled']);

/**
 * 任务是否已取消。库里的唯一口径是 `cancelled`（双 l，`tasks_status_check`），
 * 历史上界面多处按 `canceled`（单 l）判断，分支永远不命中：
 * 作者点了取消，进度条会当成「还在跑」继续转，直到观察窗口结束。
 */
export function isTaskCancelledStatus(status: string): boolean {
  return CANCELLED_STATUSES.has(status);
}

/** 「3/200 批 · 正在 ch4」这样的一行进度；抽样建档按「本」计，不报批。 */
export function archiveProgressText(
  task: Pick<TaskView, 'doneUnits' | 'totalUnits' | 'currentUnit'> & { readonly type?: string },
): string {
  const done = Number.isFinite(task.doneUnits) ? task.doneUnits : 0;
  const total = Number.isFinite(task.totalUnits) ? task.totalUnits : 0;
  const unitWord = task.type === 'archive_quick_extract' ? '本' : '批';
  const base = total > 0 ? `${String(done)}/${String(total)} ${unitWord}` : `${String(done)} ${unitWord}`;
  const unit = typeof task.currentUnit === 'string' && task.currentUnit !== '' ? ` · 正在 ${task.currentUnit}` : '';
  return `${base}${unit}`;
}

export type ArchiveWatchResult =
  | { readonly kind: 'completed'; readonly progress: string }
  | { readonly kind: 'running'; readonly progress: string }
  /** 用户主动取消：不算失败，也不再花钱；档案页可以重做。 */
  | { readonly kind: 'canceled'; readonly progress: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly progress: string };

/**
 * 盯一条抽取任务到「完成 / 真失败 / 还在跑（交还）」之一。
 * `deadlineAt` 由调用方给绝对时间，测试里不用真等；`sleep` 可注入；
 * `onProgress` **每轮都调**——界面要跟着批数走，只在结束时报一次等于没有进度。
 */
export async function watchArchiveTask(input: {
  readonly deadlineAt: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly poll: () => Promise<
    Pick<TaskView, 'status' | 'type' | 'doneUnits' | 'totalUnits' | 'currentUnit' | 'errorCode'>
  >;
  readonly onProgress?: (text: string) => void;
}): Promise<ArchiveWatchResult> {
  for (;;) {
    const task = await input.poll();
    const progress = archiveProgressText(task);
    input.onProgress?.(progress);
    if (DONE_STATUSES.has(task.status)) return { kind: 'completed', progress };
    if (isTaskCancelledStatus(task.status)) return { kind: 'canceled', progress };
    if (FAILED_STATUSES.has(task.status)) {
      return { kind: 'failed', reason: task.errorCode ?? `档案抽取未完成（${task.status}）`, progress };
    }
    if (input.now() >= input.deadlineAt) return { kind: 'running', progress };
    await input.sleep(ARCHIVE_POLL_MS);
  }
}
