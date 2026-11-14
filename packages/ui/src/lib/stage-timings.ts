/**
 * 阶段耗时上屏（P0-C）。
 *
 * `generations.stage_timings_json` 一直在写，但界面从没读过：作者只看到「这章慢」，
 * 看不出慢在记忆官、主笔、字数补齐还是自动修订。这里把那段 jsonb 变成可直接渲染的行。
 *
 * 纯函数：不读时间、不排序副作用，便于单测。
 */
'use strict';

/** 阶段键 → 中文标签。键来自 `chapter/runtime.ts` 的 `stageTimings[...]` 赋值点。 */
export const STAGE_LABELS: Readonly<Record<string, string>> = {
  memoryMs: '记忆官',
  beatMs: '拍点规划',
  writerMs: '主笔',
  fulfillmentMs: '字数补齐',
  styleCheckMs: '文风检测',
  reviseMs: '自动修订',
  auditMs: '巡检',
};

/** 渲染顺序：与生成链路的实际顺序一致，未知键排在最后（不丢数据）。 */
const STAGE_ORDER: readonly string[] = [
  'memoryMs',
  'beatMs',
  'writerMs',
  'fulfillmentMs',
  'styleCheckMs',
  'reviseMs',
  'auditMs',
];

export interface StageRow {
  readonly key: string;
  readonly label: string;
  readonly ms: number;
  /** 占总耗时的比例（0–1）；总耗时 ≤ 0 时为 0。 */
  readonly share: number;
  /** 是否是本阶段最耗时的一段（用于标色）。 */
  readonly slowest: boolean;
  /** 是否超过 60% 的总耗时：单独一段吃掉大半时间，值得提示优化。 */
  readonly dominant: boolean;
}

export interface StageSummary {
  readonly rows: readonly StageRow[];
  readonly totalMs: number;
  /** 数据里出现过、但标签表没登记的键（避免「写了却看不见」）。 */
  readonly unknownKeys: readonly string[];
}

function positive(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function summarizeStages(
  timings: Readonly<Record<string, number>> | null | undefined,
): StageSummary {
  if (timings === null || timings === undefined) return { rows: [], totalMs: 0, unknownKeys: [] };
  const entries = Object.entries(timings)
    .map(([key, value]) => ({ key, ms: positive(value) }))
    .filter((item) => item.ms > 0);
  const known = entries.filter((item) => STAGE_LABELS[item.key] !== undefined);
  const unknownKeys = entries.filter((item) => STAGE_LABELS[item.key] === undefined).map((item) => item.key);
  known.sort((a, b) => {
    const ai = STAGE_ORDER.indexOf(a.key);
    const bi = STAGE_ORDER.indexOf(b.key);
    // 未登记的已知键（理论上不存在）按耗时降序兜底
    if (ai < 0 && bi < 0) return b.ms - a.ms;
    if (ai < 0) return 1;
    if (bi < 0) return -1;
    return ai - bi;
  });
  const totalMs = known.reduce((sum, item) => sum + item.ms, 0);
  const maxMs = known.reduce((max, item) => Math.max(max, item.ms), 0);
  const rows: StageRow[] = known.map((item) => {
    const share = totalMs === 0 ? 0 : item.ms / totalMs;
    return {
      key: item.key,
      label: STAGE_LABELS[item.key] ?? item.key,
      ms: item.ms,
      share,
      slowest: item.ms === maxMs,
      dominant: share >= 0.6 && known.length > 1,
    };
  });
  return { rows, totalMs, unknownKeys };
}

/** 毫秒给人看：<1s 用整数毫秒，≥1s 用一位小数秒。 */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0';
  return ms < 1_000 ? `${String(Math.round(ms))}ms` : `${(ms / 1_000).toFixed(1)}s`;
}
