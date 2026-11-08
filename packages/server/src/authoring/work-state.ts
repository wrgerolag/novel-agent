/**
 * 作品状态机接线（PRD §9.2 / 架构 §9.1）。
 *
 * 这里补的是「有一台写好了却没人按的状态机」这段债：`@novel/core-domain` 的
 * `transitionWork`（转移表 + 守卫）此前在生产代码零消费者，结果 works.status 只有
 * `archiveWork` 一处直写 archived/draft，planning / writing / completed 三个状态
 * **永远不可达**——而作品库的徽章、书脊配色、「写作中」计数都在读它。
 *
 * 分成两层是刻意的：
 * - `resolveWorkTransition` 是纯函数（状态字符串 + 事实 → 目标态或原因），守卫口径可单测；
 * - `advanceWorkState` 才碰库，负责读事实、乐观锁写回、以及区分「自动推进」与「用户动作」两种失败语义。
 *
 * 两种失败语义必须分开：确认章纲这类动作，状态本来就该是 writing，重复触发不该把用户的主流程打断；
 * 而「标记完成 / 归档」是用户显式意图，挡回去必须给原因（比如还有活跃任务），不能静默。
 */
'use strict';

import { checkWorkGuard, transitionWork, type WorkEvent, type WorkState } from '@novel/core-domain';

/** 守卫需要的事实；由存储层一条查询取回，领域层不做 IO。 */
export interface WorkStateFacts {
  /** 本作品是否已有被用户确认过的档案（archives.status='confirmed'）。 */
  readonly archiveConfirmed: boolean;
  /** 是否已有确认的 L2 章纲。 */
  readonly l2Confirmed: boolean;
  /** 活跃任务数（queued/running/paused）；归档守卫用它。 */
  readonly activeTaskCount: number;
}

export type WorkTransition =
  | { readonly ok: true; readonly from: WorkState; readonly to: WorkState; readonly event: WorkEvent }
  | { readonly ok: false; readonly from: string; readonly event: WorkEvent; readonly reason: string };

const WORK_STATE_SET = new Set<string>(['draft', 'planning', 'writing', 'completed', 'archived']);

/**
 * 纯判定：当前状态字符串 + 事实 + 事件 → 目标态，或者一个能直接给用户看的原因。
 *
 * `paused` 是 works.status 的 CHECK 里留着的历史值（PRD 明确「暂停不是作品状态」），
 * 落到这里按未知状态处理：不猜它该往哪走，直接把「状态值不认识」报出来，
 * 因为这时候真源已经不可信，继续写只会把脏值扩散。
 */
export function resolveWorkTransition(status: string, event: WorkEvent, facts: WorkStateFacts): WorkTransition {
  if (!WORK_STATE_SET.has(status)) {
    return { ok: false, from: status, event, reason: `作品状态值无法识别（${status}），请先修正或重设` };
  }
  const from = status as WorkState;
  const outcome = transitionWork(from, event, {
    archiveConfirmed: facts.archiveConfirmed,
    l2Confirmed: facts.l2Confirmed,
    activeTaskCount: facts.activeTaskCount,
  });
  if (outcome.ok) {
    return { ok: true, from, to: outcome.to, event };
  }
  // 守卫拒绝与非法转移是两种信息，不能压成一句：
  // 前者告诉用户「还缺什么事实」（档案没确认 / 还有活跃任务），后者才需要告诉他「现在能做什么」。
  const guardFailure = checkWorkGuard(from, event, {
    archiveConfirmed: facts.archiveConfirmed,
    l2Confirmed: facts.l2Confirmed,
    activeTaskCount: facts.activeTaskCount,
  });
  if (guardFailure !== null) {
    return { ok: false, from, event, reason: guardFailure };
  }
  if (outcome.allowedEvents.length === 0) {
    return { ok: false, from, event, reason: `「${describeWorkEvent(event)}」在当前位置（${describeWorkState(from)}）不适用` };
  }
  return {
    ok: false,
    from,
    event,
    reason: `当前是「${describeWorkState(from)}」，这一步只能做：${outcome.allowedEvents
      .map((name) => describeWorkEvent(name as WorkEvent))
      .join('、')}`,
  };
}

const WORK_STATE_LABELS: Record<WorkState, string> = {
  draft: '草稿',
  planning: '规划中',
  writing: '创作中',
  completed: '已完成',
  archived: '已归档',
};

const WORK_EVENT_LABELS: Record<WorkEvent, string> = {
  archive_confirmed: '确认档案',
  outline_confirmed: '确认章纲',
  mark_completed: '标记完成',
  reopen: '重新打开',
  revert: '退回上一步',
  archive: '归档',
  restore: '恢复',
};

export function describeWorkState(state: string): string {
  return WORK_STATE_LABELS[state as WorkState] ?? state;
}

export function describeWorkEvent(event: WorkEvent): string {
  return WORK_EVENT_LABELS[event] ?? event;
}

export interface WorkStateStorePort {
  getWork(id: string): Promise<{ id: string; status: string; rowVersion: number } | null>;
  getWorkStateFacts(workId: string): Promise<WorkStateFacts>;
  updateWork(id: string, rowVersion: number, patch: { status: string }): Promise<unknown>;
}

/** 推进结果：`null` = 自动推进时发现不该动（不报错，交回调用方继续原动作）。 */
export type WorkStateOutcome = WorkTransition & { readonly workId: string };

export interface AdvanceWorkStateOptions {
  /** true = 用户显式动作，非法转移抛 409；false = 主流程上的自动推进，静默跳过。 */
  readonly strict: boolean;
}

export interface WorkStateErrorFactory {
  conflict(message: string, detail?: Record<string, unknown>): Error;
  /** 作品不存在必须是 404，不能被状态机吞成 409（§6.1 错误码表：缺失资源与状态冲突是两回事）。 */
  notFound(message: string): Error;
}

/**
 * 读事实 → 判定 → 乐观锁写回。
 *
 * 冲突时不重试：并发下两边都想改状态，谁后写谁失败是正常信号，
 * 而自动推进路径失败本就无所谓、用户动作路径失败就该告诉他「状态刚被别人改过」。
 */
export async function advanceWorkState(
  store: WorkStateStorePort,
  errors: WorkStateErrorFactory,
  workId: string,
  event: WorkEvent,
  options: AdvanceWorkStateOptions,
): Promise<WorkStateOutcome | null> {
  const work = await store.getWork(workId);
  if (work === null) {
    if (options.strict) throw errors.notFound(`作品 ${workId} 不存在`);
    return null;
  }
  const facts = await store.getWorkStateFacts(workId);
  const transition = resolveWorkTransition(work.status, event, facts);
  if (!transition.ok) {
    if (options.strict) throw errors.conflict(transition.reason, { workId, status: work.status, event });
    return null;
  }
  await store.updateWork(workId, work.rowVersion, { status: transition.to });
  return { ...transition, workId };
}
