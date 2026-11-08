/**
 * 任务中心的分区与速率（纯函数，不碰 React）。
 *
 * 为什么分区：「现在有什么在跑」和「昨天跑完了什么」混在一列时，
 * 跑着的任务会被历史记录顶出去——抽屉是滚动的，作者第一眼就看不到它。
 *
 * 为什么速率：ETA 只在近 3 章样本齐了才敢报数，前期一律「计算中」。
 * 字/分 是同一批轮询数据里现成的信号，能让作者看到「它是在动，还是卡住了」。
 */
'use strict';

import type { TaskView } from '../api/client';

/** active 区的排序权重：在跑 > 需要处理 > 停着 > 排队。 */
const STATUS_RANK: Record<string, number> = {
  running: 0,
  failed: 1,
  paused: 2,
  queued: 3,
};

export interface TaskSections {
  /** 还活着的 + 失败的：失败要人点「继续」或「取消」，不能沉到历史里。 */
  readonly active: readonly TaskView[];
  /** 已完成 / 已取消：默认折叠。 */
  readonly settled: readonly TaskView[];
}

export function splitTasks(tasks: readonly TaskView[]): TaskSections {
  const active: TaskView[] = [];
  const settled: TaskView[] = [];
  for (const task of tasks) {
    if (task.status === 'completed' || task.status === 'cancelled') settled.push(task);
    else active.push(task);
  }
  // 稳定排序：同权重保持服务端顺序（Array.prototype.sort 在 V8 上稳定）。
  active.sort((left, right) => (STATUS_RANK[left.status] ?? 9) - (STATUS_RANK[right.status] ?? 9));
  return { active, settled };
}

// ── 速率采样 ──────────────────────────────────────────────────────────────

export interface RateSample {
  /** 采样时刻（epoch ms）。 */
  readonly at: number;
  /** 该时刻的累计字数（wordsDone）。 */
  readonly words: number;
}

/** 3 分钟窗口：一章通常 1–2 分钟，窗口再短就几乎永远采不到增量。 */
export const RATE_WINDOW_MS = 3 * 60_000;
/** 少于 1 分钟跨度不报速率：两个 2s 样本之间涨几十字算出来的是噪声。 */
export const RATE_MIN_SPAN_MS = 60_000;
/** 相邻样本间隔超过 30s 视为断档（抽屉关过/页面挂起），旧样本直接丢。 */
export const RATE_GAP_MS = 30_000;

const MAX_SAMPLES = 120;

/**
 * 追加一个样本并裁掉窗口外的。
 * - 断档后从这一条重新开始，避免把「关抽屉那 10 分钟」的增量摊到 1 分钟上；
 * - 字数回落（换任务 / 服务端重置）同样重开窗口，否则会算出负速率。
 */
export function pushRateSample(
  previous: readonly RateSample[],
  sample: RateSample,
): readonly RateSample[] {
  const last = previous[previous.length - 1];
  const restart =
    last === undefined || sample.at - last.at > RATE_GAP_MS || sample.words < last.words;
  const base = restart ? [] : previous;
  const kept = base.filter((item) => sample.at - item.at <= RATE_WINDOW_MS);
  const next = [...kept, sample];
  return next.length > MAX_SAMPLES ? next.slice(next.length - MAX_SAMPLES) : next;
}

/** 字/分。样本不足、跨度为 0 或字数没涨时返回 null（宁可不显示，也不给一个假数）。 */
export function wordsPerMinute(samples: readonly RateSample[]): number | null {
  if (samples.length < 2) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (first === undefined || last === undefined) return null;
  const span = last.at - first.at;
  if (span < RATE_MIN_SPAN_MS) return null;
  const delta = last.words - first.words;
  if (delta <= 0) return null;
  return Math.round((delta / span) * 60_000);
}

/** 「约 1200 字/分」——上千取整到百，避免百分位抖动看起来像心跳。 */
export function formatRate(perMinute: number | null): string | null {
  if (perMinute === null || perMinute <= 0) return null;
  const rounded = perMinute >= 1000 ? Math.round(perMinute / 100) * 100 : Math.max(10, Math.round(perMinute / 10) * 10);
  return `约 ${String(rounded)} 字/分`;
}

export interface SampleInput {
  readonly id: string;
  readonly status: string;
  readonly words: number;
}

/**
 * 一轮轮询后各任务的样本表。三条规则分开写在这里而不是散在组件里，是因为它们
 * 都属于「容易写顺手、坏了却不报错」的情况：
 * - running：追加样本；
 * - paused：**冻结**。追加会把最后一个样本的时间推到 now，速率被时间摊薄；
 *   清空又让「暂停前多快」变成一片空白，两个都不对；
 * - 其余（completed/cancelled/failed）：丢掉，历史任务不该继续占着内存。
 */
export function advanceSamples(
  previous: Readonly<Record<string, readonly RateSample[]>>,
  tasks: readonly SampleInput[],
  at: number,
): Record<string, readonly RateSample[]> {
  const next: Record<string, readonly RateSample[]> = {};
  for (const task of tasks) {
    if (task.status === 'running') {
      next[task.id] = pushRateSample(previous[task.id] ?? [], { at, words: task.words });
      continue;
    }
    if (task.status === 'paused') {
      const frozen = previous[task.id];
      if (frozen !== undefined) next[task.id] = frozen;
    }
  }
  return next;
}
