/**
 * 记忆官调用频率（S2-AI-06；PRD FR-22「频率策略」）。
 *
 * 依据（PRD / 任务分解）：
 * - ≤20 万字：逐章（记忆官看全书但不贵，一致性收益最大）；
 * - 20–100 万字：每 5 章（checkpoint）；
 * - >100 万字：每 10 章；
 * - `mode='per_chapter'` 时可强制逐章（用户愿意付费）；
 * - 手动刷新永远可用（不走本策略，由 API 直接触发）。
 */
'use strict';

import type { MemoryMode } from './types';

export const CHECKPOINT_WORD_THRESHOLD_5 = 200_000;
export const CHECKPOINT_WORD_THRESHOLD_10 = 1_000_000;

/** 记忆间隔（章）：1 = 逐章。 */
export function memoryInterval(input: {
  readonly wordCount: number;
  readonly mode: MemoryMode;
  readonly checkpointEvery?: number;
}): number {
  if (input.mode === 'per_chapter') return 1;
  const configured = input.checkpointEvery === undefined ? 5 : Math.max(2, Math.trunc(input.checkpointEvery));
  if (input.wordCount > CHECKPOINT_WORD_THRESHOLD_10) return Math.max(10, configured);
  if (input.wordCount > CHECKPOINT_WORD_THRESHOLD_5) return Math.max(5, configured);
  // ≤20 万字：checkpoint 模式下按配置（默认 5），但首次与新卷首章必调用。
  return configured;
}

export interface MemoryCallDecision {
  readonly call: boolean;
  readonly interval: number;
  readonly reason: 'first' | 'interval_reached' | 'interval_skip' | 'per_chapter';
}

/**
 * 是否在本章调用记忆官。
 * - `lastMemoryChapterNo = null`：本作第一次 → 必调用（否则第一章就没有约束包）；
 * - `chapterNo - lastMemoryChapterNo >= interval` → 调用；
 * - 否则跳过，复用最近约束包 + 新增摘要（由调用方注入）。
 */
export function shouldCallMemory(input: {
  readonly chapterNo: number;
  readonly lastMemoryChapterNo: number | null;
  readonly wordCount: number;
  readonly mode: MemoryMode;
  readonly checkpointEvery?: number;
}): MemoryCallDecision {
  const interval = memoryInterval(input);
  if (input.mode === 'per_chapter') {
    return { call: true, interval: 1, reason: 'per_chapter' };
  }
  if (input.lastMemoryChapterNo === null) {
    return { call: true, interval, reason: 'first' };
  }
  if (input.chapterNo - input.lastMemoryChapterNo >= interval) {
    return { call: true, interval, reason: 'interval_reached' };
  }
  return { call: false, interval, reason: 'interval_skip' };
}

/** 全书巡检间隔（默认 10 章；手动巡检不受限）。 */
export function auditInterval(input: { readonly wordCount: number; readonly auditEvery?: number }): number {
  if (input.auditEvery !== undefined) return Math.max(1, Math.trunc(input.auditEvery));
  return input.wordCount > CHECKPOINT_WORD_THRESHOLD_10 ? 10 : 5;
}

/** 是否在本章采纳后触发全书巡检。 */
export function shouldAudit(input: {
  readonly chapterNo: number;
  readonly lastAuditChapterNo: number | null;
  readonly wordCount: number;
  readonly postAudit: boolean;
  readonly auditEvery?: number;
}): { call: boolean; interval: number; reason: 'disabled' | 'first' | 'interval_reached' | 'interval_skip' } {
  const interval = auditInterval(input);
  if (!input.postAudit) return { call: false, interval, reason: 'disabled' };
  if (input.lastAuditChapterNo === null) return { call: true, interval, reason: 'first' };
  if (input.chapterNo - input.lastAuditChapterNo >= interval) {
    return { call: true, interval, reason: 'interval_reached' };
  }
  return { call: false, interval, reason: 'interval_skip' };
}
