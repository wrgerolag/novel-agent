/**
 * JSON lines 日志与「正文不入日志」断言（§11）。
 *
 * 验收口径：日志中无 50 字以上连续正文。
 */
import { describe, expect, it, vi } from 'vitest';
import { createLogger, digestText, redact } from './logger';

/** 同时捕获 stdout 与 stderr（warn/error 走 stderr）。 */
function capture(): { text: () => string; restore: () => void } {
  const chunks: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  return {
    text: () => chunks.join(''),
    restore: () => {
      out.mockRestore();
      err.mockRestore();
    },
  };
}

describe('logger 输出', () => {
  it('每行是可解析 JSON，且含 ts/level/scope/msg（info→stdout，warn→stderr）', () => {
    const cap = capture();
    try {
      const logger = createLogger('test', 'info');
      logger.info('hello', { a: 1 });
      logger.warn('careful', { b: 'x' });
    } finally {
      cap.restore();
    }
    const records = cap
      .text()
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ level: 'info', scope: 'test', msg: 'hello', a: 1 });
    expect(records[1]).toMatchObject({ level: 'warn', scope: 'test', msg: 'careful', b: 'x' });
    expect(typeof records[0]?.ts).toBe('string');
  });

  it('level 阈值过滤：info 级不输出 debug', () => {
    const cap = capture();
    try {
      createLogger('test', 'info').debug('nope');
    } finally {
      cap.restore();
    }
    expect(cap.text()).toBe('');
  });
});

describe('正文不入日志（50 字断言）', () => {
  it('超过 50 字符的字段值只记摘要，不出现连续原文', () => {
    const cap = capture();
    const body = '这是一个很长的章节正文。'.repeat(10); // 90 字 > 50
    expect(body.length).toBeGreaterThan(50);
    try {
      createLogger('test', 'info').info('generation', { bodyRef: body });
    } finally {
      cap.restore();
    }
    expect(cap.text()).not.toContain(body);
    const record = JSON.parse(cap.text().trim()) as Record<string, unknown>;
    expect(record.bodyRef).toEqual({ truncated: digestText(body) });
  });

  it('恰好 50 字符的字段值原样保留（守卫线以上才摘要）', () => {
    const cap = capture();
    const value = 'x'.repeat(50);
    try {
      createLogger('test', 'info').info('m', { v: value });
    } finally {
      cap.restore();
    }
    expect(cap.text()).toContain(value);
  });

  it('digestText 只留长度与摘要', () => {
    const d = digestText('x'.repeat(50));
    expect(d).toEqual({ len: 50, sha256_16: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });

  it('敏感字段掩码', () => {
    expect(redact({ apiKey: 'sk-xxx', nested: { token: 't', keep: 1 } })).toEqual({
      apiKey: '***',
      nested: { token: '***', keep: 1 },
    });
  });
});
