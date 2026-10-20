/**
 * FakeSseRecorder —— 流式 seam 替身（S1-QA-06；支撑 SSE 帧序快照、
 * `Last-Event-ID` 重放、广播丢帧用例）。
 *
 * 与真实实现同一接口；额外提供 `dropNext(n)` 模拟广播丢帧。
 */
'use strict';

import type { SseFrame, SseRecorder } from '../types';

export class FakeSseRecorder implements SseRecorder {
  private buffer: SseFrame[] = [];
  private dropCount = 0;

  /** 丢弃接下来 n 帧（模拟广播丢帧 / 网络抖动）。 */
  dropNext(n: number): void {
    this.dropCount = n;
  }

  record(frame: SseFrame): void {
    if (this.dropCount > 0) {
      this.dropCount -= 1;
      return;
    }
    this.buffer.push(frame);
  }

  frames(): readonly SseFrame[] {
    return [...this.buffer];
  }

  replay(afterId?: string): readonly SseFrame[] {
    if (afterId === undefined) return [...this.buffer];
    const index = this.buffer.findIndex((frame) => frame.id === afterId);
    return index < 0 ? [...this.buffer] : this.buffer.slice(index + 1);
  }

  reset(): void {
    this.buffer = [];
    this.dropCount = 0;
  }
}
