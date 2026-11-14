/**
 * JSON 列的守卫式解析（P1-D D1）。
 *
 * 背景：`jsonb` 列读出来是 `unknown`，此前各处直接 `as unknown as` 强转——
 * 列里一旦混进了不是当初写入形状的数据（人工改库、旧版本迁移、bug 写入），
 * 强转会让坏数据一路流到 UI 才炸，而且炸得离写入点很远。
 *
 * 这里统一三步：null → fallback；字符串 → JSON.parse（失败即无效）；
 * 对象 → guard 校验（形状不符即无效）。无效一律回落并回调 `onInvalid`，
 * 让调用方决定是记日志还是告警——**绝不把「形状不对」悄悄当成「没问题」**。
 *
 * 纯函数：不读库、不打日志（onInvalid 由调用方注入）。
 */
'use strict';

export interface JsonColumnOptions<T> {
  /** 出错日志里的列名/用途，如 `generations.stage_timings_json`。 */
  readonly label: string;
  /** 形状守卫：通过才算数。 */
  readonly guard: (value: unknown) => value is T;
  /** 无效或缺失时的回落值。 */
  readonly fallback: T;
  /** 无效时回调（注入 logger.warn 等）；不传就静默回落。 */
  readonly onInvalid?: (message: string) => void;
}

export function parseJsonColumn<T>(raw: unknown, options: JsonColumnOptions<T>): T {
  const { label, guard, fallback, onInvalid } = options;
  if (raw === null || raw === undefined) return fallback;

  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown;
    } catch (error) {
      onInvalid?.(`${label}: jsonb 内容不是合法 JSON（${error instanceof Error ? error.message : String(error)}），已回落`);
      return fallback;
    }
  }

  if (!guard(value)) {
    onInvalid?.(`${label}: 内容形状不符合预期（${describe(value)}），已回落`);
    return fallback;
  }
  return value;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

// ── 常用守卫 ────────────────────────────────────────────────────────────

/** 全部值都是有限数字的对象（`stage_timings_json` 等）。 */
export function isNumberRecord(value: unknown): value is Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.values(record).every(
    (item) => typeof item === 'number' && Number.isFinite(item),
  );
}

/** 全部值都是字符串的对象（`prompt_versions_json` 等）。 */
export function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.values(record).every((item) => typeof item === 'string');
}

/** 任意对象（manifest 等结构由消费者自己解释，这里只挡住数组/标量）。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
