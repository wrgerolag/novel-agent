/**
 * 全局类型契约（架构 §3.2：纯类型 + 常量，无运行时逻辑；不依赖任何包）。
 *
 * 骨架期只放最小公共契约；DTO / 错误码 / 事件名 / 状态枚举在后续 WBS 展开
 * （src/dto/*、src/errors.ts、src/events.ts、src/enums.ts、src/sse.ts）。
 */

/** 全系统统一主键别名（UUIDv7 的文本值，架构 §5.1）。 */
export type NovelId = string;

/** 统一错误形状（与 src/errors.ts 的 ErrorCode 枚举配套）。 */
export interface AppError {
  readonly code: string;
  readonly message: string;
}

/** 统一结果类型：失败走错误码，不抛异常。 */
export type Result<T, E = AppError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

/** schema 版本哨兵（真实值由 storage 的迁移账本维护，架构 §5.1）。 */
export const SCHEMA_VERSION = 1;

/**
 * 上下文 manifest 的段类型白名单（架构 §9.6 / UI-05「会发送哪些内容」同源）。
 * AI-05 组装器与设置页都从这里取，禁止各写一份。
 */
export const CONTEXT_SEGMENT_KINDS = [
  'bible',
  'outline',
  'constraint',
  'previous_chapter',
  'future_plan',
  'threads',
  'summary',
  'recall',
  'reference',
  'prompt',
  'sample',
  'output_reserve',
] as const;

export type ContextSegmentKind = (typeof CONTEXT_SEGMENT_KINDS)[number];

/**
 * 字数口径版本（PRD FR-09 v1.3）。
 * 中文按字（CJK 计 1）、英文按词、数字逐码点；口径一旦变更必须升版本号，
 * 历史章节按写入时的版本解释，不允许静默改口径。
 */
export const WORD_COUNT_UNIT_VERSION = 'cjk-v1' as const;
export type WordCountUnitVersion = typeof WORD_COUNT_UNIT_VERSION;
