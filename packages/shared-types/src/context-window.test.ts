/**
 * 上下文窗口解析与输出预算估算（纯函数）。
 *
 * 缺陷背景：窗口曾被写死 128K，而本机 llama.cpp 实际只有 24K；
 * 输出预留曾只按窗口比例算，24K 下只有 ~1.8K token，写 3000 字必被截断。
 * 这两个函数就是修法的确定性内核，边界必须钉住。
 */
import { describe, expect, it } from 'vitest';
import {
  CHAPTER_WORD_TARGET_DEFAULT,
  CHAPTER_WORD_TARGET_MAX,
  CHAPTER_WORD_TARGET_MIN,
  CONTEXT_WINDOW_MAX,
  CONTEXT_WINDOW_MIN,
  DEFAULT_CONTEXT_WINDOW,
  estimateOutputTokensForChars,
  normalizeChapterWordTarget,
  resolveChatTimeoutMs,
  resolveContextWindow,
  resolveTokenRatio,
  baseUrlOrigin,
  sameBaseUrlOrigin,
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

  it('兼容设置页历史键 context_len，且新键优先（老库配置不被作废）', () => {
    expect(resolveContextWindow({ context_len: 24_576 })).toBe(24_576);
    expect(resolveContextWindow({ context_window: 32_768, context_len: 24_576 })).toBe(32_768);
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

  it('4000 字一章（项目统一口径）→ 2824 token，预留必须容得下整章', () => {
    expect(estimateOutputTokensForChars(CHAPTER_WORD_TARGET_DEFAULT)).toBe(2824);
  });
});

describe('normalizeChapterWordTarget（单章 4000 字的统一口径）', () => {
  it('区间内的值原样保留（作者把某章改成 2500 字不被覆盖）', () => {
    expect(normalizeChapterWordTarget(2500)).toBe(2500);
    expect(normalizeChapterWordTarget(CHAPTER_WORD_TARGET_MIN)).toBe(CHAPTER_WORD_TARGET_MIN);
    expect(normalizeChapterWordTarget(CHAPTER_WORD_TARGET_MAX)).toBe(CHAPTER_WORD_TARGET_MAX);
  });

  it('实测过的 250 以及缺失/非数/越界一律回落 4000', () => {
    expect(normalizeChapterWordTarget(250)).toBe(CHAPTER_WORD_TARGET_DEFAULT);
    expect(normalizeChapterWordTarget(undefined)).toBe(CHAPTER_WORD_TARGET_DEFAULT);
    expect(normalizeChapterWordTarget(null)).toBe(CHAPTER_WORD_TARGET_DEFAULT);
    expect(normalizeChapterWordTarget('abc')).toBe(CHAPTER_WORD_TARGET_DEFAULT);
    expect(normalizeChapterWordTarget(0)).toBe(CHAPTER_WORD_TARGET_DEFAULT);
    expect(normalizeChapterWordTarget(-5)).toBe(CHAPTER_WORD_TARGET_DEFAULT);
    expect(normalizeChapterWordTarget(900719)).toBe(CHAPTER_WORD_TARGET_DEFAULT);
  });

  it('数字字符串可用（模型有时把字数写成 "3500"），小数四舍五入', () => {
    expect(normalizeChapterWordTarget('3500')).toBe(3500);
    expect(normalizeChapterWordTarget(3200.6)).toBe(3201);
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

describe('sameBaseUrlOrigin（跨厂商 file-id 守卫的判据）', () => {
  it('原点只看协议+主机+端口，忽略路径与大小写', () => {
    expect(baseUrlOrigin('https://DashScope.aliyuncs.com/compatible-mode/v1/')).toBe(
      'https://dashscope.aliyuncs.com',
    );
    expect(baseUrlOrigin('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434');
    expect(baseUrlOrigin('')).toBeNull();
    expect(baseUrlOrigin(null)).toBeNull();
    // 手填的裸主机不是合法 URL：按字面比，不能因为解析失败就当「无地址」
    expect(baseUrlOrigin('localhost:8080')).toBe('localhost:8080');
    // 裸主机若被解析成「协议 + 空主机」，两台不同本机服务会被判成同一个原点（实测踩到的）
    expect(sameBaseUrlOrigin('localhost:8080', 'localhost:11434')).toBe(false);
  });

  it('同主机不同路径算同源；主机或端口不同算不同源', () => {
    expect(
      sameBaseUrlOrigin('https://x.example/compatible-mode/v1', 'https://x.example/v1'),
    ).toBe(true);
    expect(sameBaseUrlOrigin('https://a.example/v1', 'https://b.example/v1')).toBe(false);
    expect(sameBaseUrlOrigin('http://127.0.0.1:11434/v1', 'http://127.0.0.1:8080/v1')).toBe(false);
  });

  it('任一侧为空 → 判同源：老数据没登记端点、测试注入网关没有 baseUrl，都不能因为不知道就关掉功能', () => {
    expect(sameBaseUrlOrigin(null, 'https://a.example/v1')).toBe(true);
    expect(sameBaseUrlOrigin('https://a.example/v1', undefined)).toBe(true);
    expect(sameBaseUrlOrigin('  ', 'https://b.example/v1')).toBe(true);
  });
});
