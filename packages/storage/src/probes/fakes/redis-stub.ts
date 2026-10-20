/**
 * RedisStub —— Redis seam 替身（S1-QA-06；支撑 EX-23/EX-24、ADR-20
 * 降级矩阵逐行断言）。
 *
 * 四档可中途切换（切换点在下一次命令边界，命令要么全成功要么全降级）：
 * - `down`              连不上（connect_failed）
 * - `command_error`     命令抛错（unknown）
 * - `empty`             返回空（AOF 查询为空 → 视为未开启）
 * - `dropped_broadcast` 广播丢帧（ping/AOF 正常，broadcast 丢失）
 */
'use strict';

import type { RedisPingResult, RedisProbe } from '../types';

export type RedisStubMode = 'down' | 'command_error' | 'empty' | 'dropped_broadcast';

export const REDIS_STUB_MODES: readonly RedisStubMode[] = [
  'down',
  'command_error',
  'empty',
  'dropped_broadcast',
] as const;

export class RedisStub implements RedisProbe {
  private current: RedisStubMode;
  private modeSwitches = 0;
  private broadcasts = 0;

  constructor(initial: RedisStubMode = 'down') {
    this.current = initial;
  }

  setMode(mode: RedisStubMode): void {
    this.current = mode;
    this.modeSwitches += 1;
  }

  mode(): RedisStubMode {
    return this.current;
  }

  switches(): number {
    return this.modeSwitches;
  }

  async ping(timeoutMs: number): Promise<RedisPingResult> {
    void timeoutMs;
    switch (this.current) {
      case 'down':
        return { ok: false, cause: 'connect_failed', message: 'RedisStub：连不上（ECONNREFUSED）' };
      case 'command_error':
        return { ok: false, cause: 'unknown', message: 'RedisStub：命令执行失败（ERR）' };
      case 'empty':
        return { ok: true, roundTripMs: 0 };
      case 'dropped_broadcast':
        return { ok: true, roundTripMs: 1 };
    }
  }

  async aofEnabled(): Promise<boolean> {
    switch (this.current) {
      case 'down':
        throw new Error('RedisStub：连不上，无法查询 INFO persistence');
      case 'command_error':
        throw new Error('RedisStub：INFO persistence 执行失败');
      case 'empty':
        return false; // 空响应 → 不能确认 AOF 已开
      case 'dropped_broadcast':
        return true;
    }
  }

  /**
   * 广播一帧（模拟 ADR-20 的 broadcast 原语）。
   * @returns 是否送达；`dropped_broadcast` 档返回 false（丢帧）。
   */
  broadcast(frame: string): boolean {
    void frame;
    this.broadcasts += 1;
    return this.current !== 'dropped_broadcast';
  }

  broadcastCount(): number {
    return this.broadcasts;
  }
}
