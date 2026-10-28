/**
 * 上下文窗口解析与输出预算估算（纯函数）。
 *
 * 缺陷背景：窗口曾被写死 128K，而本机 llama.cpp 实际只有 24K；
 * 输出预留曾只按窗口比例算，24K 下只有 ~1.8K token，写 3000 字必被截断。
 * 这两个函数就是修法的确定性内核，边界必须钉住。
 */
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_WINDOW_MAX,
  CONTEXT_WINDOW_MIN,
  DEFAULT_CONTEXT_WINDOW,
  estimateOutputTokensForChars,
  resolveChatTimeoutMs,
  resolveContextWindow,
  resolveTokenRatio,
} from './index';

describe('resolveContextWindow', () => {
  it('读 capabilities.context_window（本机档 24K）', () => {
    expect(resolveContextWindow({ context_window: 24_576 })).toBe(24_576);
    expect(resolveContextWindow({ context_window: 262_144, streaming: true })).toBe(262_144);
  });

  it('缺失/空 → 128K 兜底（远端模型行为不变）', () => {
    expect(resolveContextWindow(null)).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow(undefined)).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow({})).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow({ context_window: null })).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  it('越界与错类型一律回落，不把坏配置带进预算', () => {
    expect(resolveContextWindow({ context_window: CONTEXT_WINDOW_MIN - 1 })).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow({ context_window: CONTEXT_WINDOW_MAX + 1 })).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow({ context_window: '24576' })).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow({ context_window: Number.NaN })).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow('not-an-object')).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  it('小数向下取整（窗口必须是整数 token）', () => {
    expect(resolveContextWindow({ context_window: 24_576.9 })).toBe(24_576);
  });
});

describe('estimateOutputTokensForChars', () => {  it('3000 字一章 → 2118 token（1 token≈1.7 字，再加 1.2 余量）', () => {
    expect(estimateOutputTokensForChars(3000)).toBe(2118);
  });

  it('非正数 → 0，不产生负数预算', () => {
    expect(estimateOutputTokensForChars(0)).toBe(0);
    expect(estimateOutputTokensForChars(-100)).toBe(0);
    expect(estimateOutputTokensForChars(Number.NaN)).toBe(0);
  });

  it('随字数单调递增', () => {
    expect(estimateOutputTokensForChars(1000)).toBeLessThan(estimateOutputTokensForChars(2000));
    expect(estimateOutputTokensForChars(2000)).toBeLessThan(estimateOutputTokensForChars(3000));
  });
});

describe('resolveTokenRatio', () => {
  it('读 capabilities.token_ratio（分词器不同的模型可自报系数）', () => {
    expect(resolveTokenRatio({ token_ratio: 1.4 })).toBe(1.4);
    expect(resolveTokenRatio({ token_ratio: 2 })).toBe(2);
  });

  it('缺失/越界/错类型 → 回落 1.7，不把坏系数带进预算', () => {
    expect(resolveTokenRatio(null)).toBe(1.7);
    expect(resolveTokenRatio({})).toBe(1.7);
    expect(resolveTokenRatio({ token_ratio: 0.1 })).toBe(1.7);
    expect(resolveTokenRatio({ token_ratio: 9 })).toBe(1.7);
    expect(resolveTokenRatio({ token_ratio: '1.5' })).toBe(1.7);
  });
});

describe('resolveChatTimeoutMs', () => {
  it('读 capabilities.timeout_ms（本机 27B 一章 27 分钟，必须能配到 ≥30 分钟）', () => {
    expect(resolveChatTimeoutMs({ timeout_ms: 1_800_000 })).toBe(1_800_000);
    expect(resolveChatTimeoutMs({ timeout_ms: 600_000 })).toBe(600_000);
  });

  it('缺失 → 默认 60s；越界/错类型 → 同样回落默认', () => {
    expect(resolveChatTimeoutMs(null)).toBe(60_000);
    expect(resolveChatTimeoutMs({})).toBe(60_000);
    expect(resolveChatTimeoutMs({ timeout_ms: 1_000 })).toBe(60_000);
    expect(resolveChatTimeoutMs({ timeout_ms: 5_000_000 })).toBe(60_000);
    expect(resolveChatTimeoutMs({ timeout_ms: '600000' })).toBe(60_000);
  });
});
