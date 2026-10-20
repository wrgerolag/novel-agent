/**
 * FakeClock —— 时钟 seam 替身（S1-QA-06；支撑备份 7 份 FIFO、预算窗口、ETA）。
 *
 * `advance(ms)` 只对替身有效（真实 Clock 是空实现，见 probes/real.ts）。
 */
'use strict';

import type { Clock } from '../types';

export class FakeClock implements Clock {
  private current: Date;

  constructor(start: Date | string = '2026-01-01T00:00:00.000Z') {
    this.current = typeof start === 'string' ? new Date(start) : new Date(start.getTime());
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  /** 本地日期 YYYY-MM-DD（与真实实现同口径）。 */
  today(): string {
    return this.current.toISOString().slice(0, 10);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }

  /** 推进整天（备份 FIFO 用例用）。 */
  advanceDays(days: number): void {
    this.advance(days * 24 * 60 * 60 * 1000);
  }

  set(date: Date | string): void {
    this.current = typeof date === 'string' ? new Date(date) : new Date(date.getTime());
  }
}
