/**
 * 配置坏字符闸门（2026-11-02 实踩：qwen-long 的 Key 里混了全角冒号「：」，
 * Node 抛 ByteString TypeError，被兜成「模型服务不可达」，界面上像断网）。
 *
 * 三条要钉住：
 * ① 定位准确——`Bearer ` 占 7 个字符，所以报错 index 11 ↔ Key 第 5 个字符；
 * ② 文案能照着改（点名全角冒号 + 码点）；
 * ③ **一个字都不发**——闸门必须在 fetch 之前生效。
 */
import { describe, expect, it } from 'vitest';
import type { FetchStub } from '@novel/storage';
import { assertAsciiConfig, badCharMessage, findBadChar, normalizeAsciiPunctuation } from './ascii-guard';
import { ModelGatewayError } from './errors';
import { createOpenAiCompatibleGateway } from './openai-compatible';

describe('findBadChar', () => {
  it('全角冒号定位到 Key 第 5 个字符（对应 Node 报错的 index 11）', () => {
    const bad = findBadChar('sk-1：abc');
    expect(bad).not.toBeNull();
    expect(bad?.index).toBe(4);
    expect(bad?.position).toBe(5);
    expect(bad?.char).toBe('：');
    expect(bad?.codePoint).toBe('U+FF1A');
    expect(bad?.hint).toContain('全角冒号');
  });

  it('纯 ASCII / 空串 / 制表符都不算坏字符', () => {
    expect(findBadChar('sk-abcdef-1234')).toBeNull();
    expect(findBadChar('')).toBeNull();
    expect(findBadChar('sk-\tabc')).toBeNull();
  });

  it('中文、全角空格、emoji 都能认出来（emoji 不按代理对拆成半个字符）', () => {
    expect(findBadChar('sk-ab键')?.char).toBe('键');
    expect(findBadChar('sk-ab　cd')?.hint).toContain('全角空格');
    expect(findBadChar('sk-a😀')?.char).toBe('😀');
  });
});

describe('assertAsciiConfig', () => {
  it('Key 有坏字符 → E_KEY_INVALID，文案点名第几个字符与改法', () => {
    let caught: unknown = null;
    try {
      assertAsciiConfig('Key', 'sk-1：abc');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModelGatewayError);
    const gatewayError = caught as ModelGatewayError;
    expect(gatewayError.code).toBe('E_KEY_INVALID');
    expect(gatewayError.message).toContain('第 5 个字符');
    expect(gatewayError.message).toContain('U+FF1A');
    expect(gatewayError.message).toContain('全角冒号');
  });

  it('baseUrl 用 E_UPSTREAM（地址错不等于 Key 无效）', () => {
    let caught: unknown = null;
    try {
      assertAsciiConfig('baseUrl', 'https：//dashscope.aliyuncs.com/v1', 'E_UPSTREAM');
    } catch (error) {
      caught = error;
    }
    expect((caught as ModelGatewayError).code).toBe('E_UPSTREAM');
    expect(badCharMessage('baseUrl', findBadChar('https：//x')!)).toContain('半角 ASCII');
  });
});

describe('normalizeAsciiPunctuation', () => {
  it('全角冒号/斜杠/等号拉回半角（Key 与 baseUrl 的最常见误输）', () => {
    expect(normalizeAsciiPunctuation('sk-1：abcdefg')).toBe('sk-1:abcdefg');
    expect(normalizeAsciiPunctuation('https：／／dashscope.aliyuncs.com／v1')).toBe(
      'https://dashscope.aliyuncs.com/v1',
    );
    expect(normalizeAsciiPunctuation('sk-a＝b')).toBe('sk-a=b');
  });

  it('干净值原样返回；全角空格不猜（留给闸门报错）', () => {
    expect(normalizeAsciiPunctuation('sk-abcdef')).toBe('sk-abcdef');
    expect(normalizeAsciiPunctuation('sk-ab　cd')).toBe('sk-ab　cd');
    expect(normalizeAsciiPunctuation('sk-ab键')).toBe('sk-ab键');
  });
});

describe('网关：坏 Key 在 fetch 之前拦下', () => {
  it('0 次网络调用，错误码 E_KEY_INVALID 而不是「不可达」', async () => {
    let calls = 0;
    const stub: FetchStub = {
      fetch: () => {
        calls += 1;
        throw new Error('闸门失效：请求已经发出去了');
      },
    };
    const gateway = createOpenAiCompatibleGateway({
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-1：abcdefg',
      model: 'qwen-long',
      fetchStub: stub,
    });

    let caught: unknown = null;
    try {
      await gateway.streamChat({ messages: [{ role: 'user', content: 'ping' }], maxTokens: 1 });
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(0);
    expect((caught as ModelGatewayError).code).toBe('E_KEY_INVALID');
    // 文案可以顺带解释「为什么以前报成不可达」，但不能以它开头——那就又误导了
    expect((caught as ModelGatewayError).message).toMatch(/^Key 第 5 个字符/u);
  });
});
