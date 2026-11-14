/**
 * 强类型记录 → 松散 Record 的边界桥（P1-D D4）。
 *
 * 背景：ChapterRuntime / AuthoringRuntime 的接口面（`packages/server/src/chapter/runtime.ts:377`
 * 起）返回 `Record<string, unknown>`，而实现内部全部是强类型记录。跨这条边界时**必须**走
 * 本文件的两个函数，禁止再散落 `as unknown as` 双重断言——`grep asRecord` 即可审计全部桥点。
 *
 * 为什么不把接口面改成强类型：那是 C4/C5 级别的接口重构（牵动全部路由与 UI mock），
 * 收益是类型提示，代价是数千行 diff。桥接是诚实的中间态。
 *
 * 为什么不约束 `T extends object`：原强转也允许 null/联合类型过桥（编译期静默、运行期由
 * 消费方判空），这里保持逐字等价的语义；需要「可空」语义的地方显式用 asRecordOrNull。
 */
'use strict';

export function asRecord<T>(value: T): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

export function asRecordOrNull<T>(value: T): Record<string, unknown> | null {
  return (value ?? null) as unknown as Record<string, unknown> | null;
}

export function asRecords<T>(items: readonly T[]): readonly Record<string, unknown>[] {
  return items as unknown as readonly Record<string, unknown>[];
}
