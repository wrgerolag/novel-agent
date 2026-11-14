/**
 * 模型输出的 JSON 抽取（P1-3）——全仓唯一实现。
 *
 * 此前每个调用方各写一份「去围栏 + 取首个 `{...}` + JSON.parse」：有的用括号配对，
 * 有的用 `lastIndexOf('}')`（遇到模型在 JSON 后追加一段解释就整段废掉），
 * 有的不认数组，有的报错文案让人误以为是提示词问题（其实是 max_tokens 截断）。
 * 这里把「从自由文本里取出那块 JSON」收敛成一处，各调用方只保留自己的兜底策略
 * （抛错 / 返回 null / 返回 reason）。
 *
 * 不做的事：不修中文引号、不猜字段名、不补全截断的 JSON——那属于「把坏输出包装成好输出」，
 * 会把解析失败变成更难查的字段缺失。唯一的修复是删尾逗号（模型最常见的语法小错）。
 */
'use strict';

export type JsonPayloadErrorCode =
  /** 输出里根本没有 `{` 或 `[`。 */
  | 'E_JSON_MISSING'
  /** 括号没闭合（多为 max_tokens 截断）。 */
  | 'E_JSON_TRUNCATED'
  /** 括号闭合了，但不是合法 JSON（语法错）。 */
  | 'E_JSON_INVALID'
  /** 合法 JSON，但形状不对（要对象给了数组，或反过来）。 */
  | 'E_JSON_SHAPE';

export class JsonPayloadError extends Error {
  readonly code: JsonPayloadErrorCode;

  constructor(code: JsonPayloadErrorCode, message: string) {
    super(message);
    this.name = 'JsonPayloadError';
    this.code = code;
  }
}

export type JsonExpect = 'object' | 'array' | 'any';

export interface ParseJsonPayloadOptions {
  /** 期望形状，默认 'object'。 */
  readonly expect?: JsonExpect;
  /** 网关 finish_reason：`length` 时把「括号未闭合」明确说成截断。 */
  readonly finishReason?: string | null | undefined;
  /** 是否修复尾逗号（默认 true）。 */
  readonly repair?: boolean;
}

/** 去掉 markdown 围栏（```json ... ``` 或无语言标记的 ```），失败时原样返回。 */
export function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)\s*```/u.exec(trimmed);
  return (fenced?.[1] ?? trimmed).trim();
}

/** 仅删尾逗号：`,` 紧跟 `}` 或 `]`（字符串内的不算，见 `stripTrailingCommas` 的扫描）。 */
function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ',') {
      // 向前看下一个非空白字符
      let next = index + 1;
      while (next < text.length && /\s/u.test(text[next]!)) next += 1;
      const nextChar = text[next];
      if (nextChar === '}' || nextChar === ']') continue; // 丢掉这个逗号
    }
    out += char;
  }
  return out;
}

/**
 * 取出第一块平衡的 JSON（对象或数组），字符串内的括号不计。
 * 括号未闭合时抛 `E_JSON_TRUNCATED`——这是「输出预算不够」的信号，不是「提示词写错」。
 */
export function extractJsonSlice(text: string, options: ParseJsonPayloadOptions = {}): string {
  const expect = options.expect ?? 'object';
  const body = stripJsonFence(text);
  const objectStart = body.indexOf('{');
  const arrayStart = body.indexOf('[');
  if (objectStart < 0 && arrayStart < 0) {
    throw new JsonPayloadError('E_JSON_MISSING', '输出里没有 JSON 对象或数组');
  }
  // 期望形状优先，但另一种形状存在时也取它——让调用方拿到 E_JSON_SHAPE
  // 而不是误报「没有 JSON」（要对象给了数组，和输出里真没有 JSON 是两件事）。
  let start: number;
  if (expect === 'object' && objectStart >= 0) start = objectStart;
  else if (expect === 'array' && arrayStart >= 0) start = arrayStart;
  else if (objectStart < 0) start = arrayStart;
  else if (arrayStart < 0) start = objectStart;
  else start = Math.min(objectStart, arrayStart);

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < body.length; index += 1) {
    const char = body[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']');
      continue;
    }
    if (char === '}' || char === ']') {
      if (stack.pop() !== char) {
        throw new JsonPayloadError('E_JSON_INVALID', 'JSON 括号不配对');
      }
      if (stack.length === 0) return body.slice(start, index + 1);
    }
  }
  throw new JsonPayloadError(
    'E_JSON_TRUNCATED',
    options.finishReason === 'length'
      ? '输出被 max_tokens 截断（finish_reason=length），JSON 不完整'
      : 'JSON 不完整（括号未闭合）',
  );
}

/** 解析出 JSON 值；形状不符抛 `E_JSON_SHAPE`。 */
export function parseJsonPayload(text: string, options: ParseJsonPayloadOptions = {}): unknown {
  const expect = options.expect ?? 'object';
  const slice = extractJsonSlice(text, options);
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch (error) {
    if (options.repair === false) {
      throw new JsonPayloadError(
        'E_JSON_INVALID',
        `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const repaired = stripTrailingCommas(slice);
    if (repaired === slice) {
      throw new JsonPayloadError(
        'E_JSON_INVALID',
        `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      parsed = JSON.parse(repaired);
    } catch {
      throw new JsonPayloadError(
        'E_JSON_INVALID',
        `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (expect === 'object' && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
    throw new JsonPayloadError('E_JSON_SHAPE', 'JSON 不是对象');
  }
  if (expect === 'array' && !Array.isArray(parsed)) {
    throw new JsonPayloadError('E_JSON_SHAPE', 'JSON 不是数组');
  }
  return parsed;
}

/** 同 `parseJsonPayload`，但失败返回 null（旁路增强用它：读不懂就算了，不打断主链）。 */
export function tryParseJsonPayload(
  text: string,
  options: ParseJsonPayloadOptions = {},
): unknown | null {
  try {
    return parseJsonPayload(text, options);
  } catch {
    return null;
  }
}

/** 取对象：失败返回 null。 */
export function tryParseJsonObject(
  text: string,
  options: Omit<ParseJsonPayloadOptions, 'expect'> = {},
): Record<string, unknown> | null {
  const parsed = tryParseJsonPayload(text, { ...options, expect: 'object' });
  return parsed === null ? null : (parsed as Record<string, unknown>);
}
