/**
 * FakeDbProbe —— 数据库 seam 替身（S1-QA-06；支撑 EX-22、连接池耗尽、
 * 错误码映射用例）。
 *
 * 能力：
 * - `failNext(cause)`：下一次 ping 失败并给出指定 cause（一次性）
 * - `setPingOk(false, cause)`：持续失败
 * - 可配置 listenAddresses / extensions / connectionCount，喂给 /doctor 判据
 *
 * 错误码映射（ECONNREFUSED / 57P01 / 53300 → cause）由生产实现
 * `mapPgErrorCause`（drivers/pg/probe.ts）承担，本替身只消费映射结果。
 */
'use strict';

import type { DbFailCause, DbPingResult, DbProbe } from '../types';

export class FakeDbProbe implements DbProbe {
  private pingOk = true;
  private currentCause: DbFailCause = 'connect_failed';
  private pendingFail: DbFailCause | null = null;
  private listen: string[] = ['127.0.0.1'];
  private ext: Array<{ name: string; version: string }> = [
    { name: 'vector', version: '0.8.0' },
    { name: 'pg_trgm', version: '1.6' },
    { name: 'pgcrypto', version: '1.3' },
  ];
  private connections = 0;
  private pingCalls = 0;

  /** 下一次 ping 失败（一次性）。 */
  failNext(cause: DbFailCause = 'connect_failed'): void {
    this.pendingFail = cause;
  }

  /** 持续成功/失败。 */
  setPingOk(ok: boolean, cause: DbFailCause = 'connect_failed'): void {
    this.pingOk = ok;
    this.currentCause = cause;
  }

  setListenAddresses(addresses: string[]): void {
    this.listen = [...addresses];
  }

  setExtensions(extensions: Array<{ name: string; version: string }>): void {
    this.ext = [...extensions];
  }

  setConnectionCount(count: number): void {
    this.connections = count;
  }

  pingCallsCount(): number {
    return this.pingCalls;
  }

  async ping(timeoutMs: number): Promise<DbPingResult> {
    void timeoutMs;
    this.pingCalls += 1;
    if (this.pendingFail !== null) {
      const cause = this.pendingFail;
      this.pendingFail = null;
      return { ok: false, cause, message: `FakeDbProbe：模拟失败（${cause}）` };
    }
    if (!this.pingOk) {
      return { ok: false, cause: this.currentCause, message: `FakeDbProbe：持续失败（${this.currentCause}）` };
    }
    return { ok: true, roundTripMs: 1 };
  }

  async serverVersion(): Promise<string> {
    return '16.10';
  }

  async listenAddresses(): Promise<string[]> {
    return [...this.listen];
  }

  async extensions(): Promise<Array<{ name: string; version: string }>> {
    return this.ext.map((e) => ({ ...e }));
  }

  async connectionCount(): Promise<number> {
    return this.connections;
  }
}
