/**
 * 对账运行时（接口 56：`POST/GET /ops/reconcile`，ADR-07 / EX-24）。
 *
 * 职责：
 * - `POST` 触发一次对账（默认 `tick`；`mode:'boot'` 走启动期复位口径）
 * - `GET` 返回**上次报告** + **当前不变式 I1–I5**（前端/排障不需要自己拼 SQL）
 * - PG 不可用（EX-22）→ 抛 503 E_DB_UNAVAILABLE，绝不假装「对账成功」
 *
 * Redis 不可用不是错误（ADR-20）：报告里 `queueBackend='memory'`、details 标注降级即可。
 */
'use strict';

import {
  checkInvariants,
  createPoolExecutor,
  createRedisQueue,
  reconcileOnBoot,
  reconcileTick,
  type Executor,
  type InvariantReport,
  type PgPool,
  type QueueStore,
  type ReconcileMode,
  type ReconcileReport,
  type ReconcileScope,
} from '@novel/storage';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';

export interface ReconcileRequest {
  /** 默认 'queue'（只对队列/租约），'all' 表示含 PG 侧全量检查。 */
  readonly scope?: ReconcileScope;
  /** 默认 'tick'；'boot' 会复位 running 任务与孤儿生成。 */
  readonly mode?: ReconcileMode;
}

export interface OpsRuntime {
  /** 触发对账并缓存报告。 */
  reconcile(request?: ReconcileRequest): Promise<ReconcileReport>;
  /** 上次对账报告（未跑过为 null）。 */
  lastReport(): ReconcileReport | null;
  /** 当前不变式判定（不触发修复）。 */
  invariants(): Promise<InvariantReport>;
  /** 释放 Redis 连接（优雅退出）。 */
  dispose(): Promise<void>;
}

export interface OpsRuntimeOptions {
  /** PG 连接池（EX-22 降级时为 null）。 */
  readonly pool: PgPool | null;
  readonly logger?: Logger;
  /** 注入队列（测试用；默认按 config.redisUrl 建）。 */
  readonly queue?: QueueStore;
}

/** PG 不可用时的 503（与 EX-22 同口径）。 */
export class OpsDbUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'E_DB_UNAVAILABLE';
  readonly retryAfter = 2;

  constructor() {
    super('数据库未连接：无法执行对账，请确认 PostgreSQL 已启动后重试');
    this.name = 'OpsDbUnavailableError';
  }
}

/** 构造对账运行时。 */
export function createOpsRuntime(config: AppConfig, options: OpsRuntimeOptions): OpsRuntime {
  const queue =
    options.queue ??
    createRedisQueue({
      url: config.redisUrl,
      leaseTtlMs: 30_000,
      runnerId: `server-${String(process.pid)}`,
    });

  const executorOf = (): Executor => {
    if (options.pool === null) throw new OpsDbUnavailableError();
    return createPoolExecutor(options.pool);
  };

  let last: ReconcileReport | null = null;

  return {
    async reconcile(request = {}) {
      const executor = executorOf();
      const mode = request.mode ?? 'tick';
      const report =
        mode === 'boot'
          ? await reconcileOnBoot(executor, queue)
          : await reconcileTick(executor, queue);
      last = report;
      options.logger?.info('reconcile 完成', {
        mode: report.mode,
        repaired: report.repaired,
        drifted: report.drifted,
        queueBackend: report.queueBackend,
        invariantsPass: report.invariants.pass,
      });
      return report;
    },

    lastReport: () => last,

    async invariants() {
      return checkInvariants(executorOf(), queue);
    },

    async dispose() {
      await queue.close();
    },
  };
}
