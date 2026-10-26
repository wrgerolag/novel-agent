/**
 * JSON lines 日志（§11「日志为 JSON lines 且正文不入日志」）。
 *
 * 纪律：
 * - 每行一个 JSON 对象：{ts, level, scope, msg, ...fields}
 * - **正文（章节/参考书/模型输出）永不入日志**：调用方只允许传结构化字段；
 *   需要引用文本时用 digestText() 记长度与摘要。QA 断言：日志中无 50 字以上连续正文。
 * - 凭证字段（key/token/password/secret/authorization/cookie）一律掩码（抽查 20 条无泄漏）。
 * - warn/error 走 stderr，debug/info 走 stdout。
 */
'use strict';

import { createHash } from 'node:crypto';
import type { LogLevel } from './config';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** 凭证键名（字段名子串匹配，大小写均可）。 */
const CREDENTIAL_KEY_PATTERN = /key|token|password|secret|authorization|cookie/i;

/**
 * 文本摘要（长度 + sha256 前 16 位）——正文引用一律经此函数。
 */
export function digestText(text: string): { len: number; sha256_16: string } {
  return {
    len: text.length,
    sha256_16: createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16),
  };
}

/**
 * 字段值长度守卫（§11：日志中无 50 字以上连续正文）。
 * 超过 50 字符的**字段值**一律只记摘要——msg 由调用方保证是短诊断文本。
 */
export const MAX_FIELD_TEXT_LEN = 50;

/** 递归掩码（凭证键值替换为 ***；超长字段值截断并记摘要）。 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth-exceeded]';
  if (typeof value === 'string') {
    return value.length > MAX_FIELD_TEXT_LEN
      ? { truncated: digestText(value) }
      : value;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = CREDENTIAL_KEY_PATTERN.test(k) ? '***' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface LogFields {
  readonly [key: string]: unknown;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(scopeSuffix: string): Logger;
}

/** 构造 JSON lines logger（level 以下的级别不输出）。 */
export function createLogger(scope: string, level: LogLevel = 'info'): Logger {
  const threshold = LEVEL_ORDER[level] ?? LEVEL_ORDER.info;

  function emit(logLevel: LogLevel, msg: string, fields?: LogFields): void {
    if (LEVEL_ORDER[logLevel] < threshold) return;
    const record = {
      ts: new Date().toISOString(),
      level: logLevel,
      scope,
      msg,
      ...(fields ? (redact(fields) as LogFields) : {}),
    };
    const line = JSON.stringify(record);
    if (logLevel === 'warn' || logLevel === 'error') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (suffix) => createLogger(`${scope}:${suffix}`, level),
  };
}
