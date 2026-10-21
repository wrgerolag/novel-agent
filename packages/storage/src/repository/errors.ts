/**
 * 仓储层错误（§6.1 错误码表：状态冲突统一 `E_STATE_CONFLICT` / HTTP 409）。
 *
 * 为什么不用裸 Error：路由层要「按类型映射状态码 + 给 UI 可操作提示」，
 * 字符串匹配 message 是最容易在重构中静默失效的写法。
 */
'use strict';

/** 状态冲突基类（HTTP 409）。 */
export class StateConflictError extends Error {
  readonly code: string = 'E_STATE_CONFLICT';
  readonly httpStatus = 409;

  constructor(
    readonly entity: string,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** 乐观锁冲突（`WHERE id=? AND row_version=?` 影响 0 行）。 */
export class RowVersionConflictError extends StateConflictError {
  constructor(
    entity: string,
    readonly id: string,
    readonly expectedRowVersion: number,
  ) {
    super(entity, `${entity}(${id}) 的 row_version 已变化（期望 ${expectedRowVersion}，更新影响 0 行）——请拉取最新版本后重试`);
  }
}

/** 并发唯一约束冲突（partial unique：一章一活跃生成 / 一作品一活跃任务）。 */
export class ActiveConflictError extends StateConflictError {
  /** §6.2：同章活跃生成/同作品同类型活跃任务的专用码。 */
  override readonly code = 'E_ACTIVE_TASK_EXISTS';

  constructor(
    entity: string,
    readonly constraint: string,
    readonly detail: string,
  ) {
    super(entity, `${entity} 已存在活跃记录（${constraint}）：${detail}`);
  }
}

/** 磁盘不足 / 卷不可写（EX-13；507 Insufficient Storage）。 */
export class DiskFullError extends Error {
  readonly code = 'E_DISK_FULL';
  readonly httpStatus = 507;

  constructor(
    readonly requiredBytes: number,
    readonly freeBytes: number | null,
    cause?: string,
  ) {
    super(
      `磁盘空间不足或不可写：需要 ${String(requiredBytes)} 字节，剩余 ${freeBytes === null ? '未知' : String(freeBytes)} 字节` +
        (cause === undefined ? '' : `（${cause}）`),
    );
    this.name = 'DiskFullError';
  }
}

/** PG 唯一约束名 → 业务错误的映射（只映射我们自己的两个 partial unique）。 */
export const UNIQUE_CONSTRAINT_HINTS: Readonly<Record<string, string>> = {
  ux_active_generation: '同一章只允许一个活跃的正文生成；记忆/巡检 kind 不受限（ADR-14）',
  ux_active_task: '同一作品同一类型只允许一个活跃任务（ADR-14）',
};

/** 判定是否唯一约束冲突（PG SQLSTATE 23505）。 */
export function isUniqueViolation(error: unknown): error is { code: string; constraint?: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}
