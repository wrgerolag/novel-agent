/** P1-3：统一 JSON 抽取的畸形输入矩阵（12 种）。 */
import { describe, expect, it } from 'vitest';
import {
  JsonPayloadError,
  extractJsonSlice,
  parseJsonPayload,
  stripJsonFence,
  tryParseJsonObject,
} from './json-payload';

describe('stripJsonFence', () => {
  it('去 ```json / ``` 围栏；无围栏原样返回', () => {
    expect(stripJsonFence('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(stripJsonFence('```\n{"a":1}\n```')).toBe('{"a":1}');
    expect(stripJsonFence('  {"a":1}  ')).toBe('{"a":1}');
  });
});

describe('parseJsonPayload：畸形输出矩阵', () => {
  it('① 纯 JSON', () => {
    expect(parseJsonPayload('{"a":1}')).toEqual({ a: 1 });
  });

  it('② markdown 围栏', () => {
    expect(parseJsonPayload('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('③ 前后有解释文字', () => {
    expect(parseJsonPayload('好的，结果如下：\n{"a":1}\n以上。')).toEqual({ a: 1 });
  });

  it('④ JSON 之后还有一段带括号的解释（lastIndexOf 式取法会切坏）', () => {
    const text = '{"a":1}\n\n说明：字段 {b} 是占位。';
    expect(parseJsonPayload(text)).toEqual({ a: 1 });
  });

  it('⑤ 尾逗号（可修复）', () => {
    expect(parseJsonPayload('{"a":1,"b":[1,2,],}')).toEqual({ a: 1, b: [1, 2] });
  });

  it('⑥ 字符串里含括号与尾逗号形状，不能被误修', () => {
    expect(parseJsonPayload('{"a":"}],","b":"x,y"}')).toEqual({ a: '}],', b: 'x,y' });
  });

  it('⑦ 嵌套对象与转义引号', () => {
    expect(parseJsonPayload('{"a":{"b":"he said \\"hi\\""},"c":[{"d":1}]}')).toEqual({
      a: { b: 'he said "hi"' },
      c: [{ d: 1 }],
    });
  });

  it('⑧ 截断（括号未闭合）→ E_JSON_TRUNCATED，并指出 max_tokens', () => {
    try {
      parseJsonPayload('{"a":1,"b":[1,2', { finishReason: 'length' });
      expect.unreachable('应当抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(JsonPayloadError);
      expect((error as JsonPayloadError).code).toBe('E_JSON_TRUNCATED');
      expect((error as Error).message).toContain('max_tokens');
    }
  });

  it('⑨ 完全没有 JSON → E_JSON_MISSING', () => {
    expect(() => parseJsonPayload('抱歉，我无法完成。')).toThrowError(/没有 JSON/u);
    try {
      parseJsonPayload('抱歉');
    } catch (error) {
      expect((error as JsonPayloadError).code).toBe('E_JSON_MISSING');
    }
  });

  it('⑩ 语法错（非尾逗号）→ E_JSON_INVALID，不做过度修复', () => {
    try {
      parseJsonPayload('{a:1}');
      expect.unreachable('应当抛错');
    } catch (error) {
      expect((error as JsonPayloadError).code).toBe('E_JSON_INVALID');
    }
  });

  it('⑪ 形状不符：要对象给数组 → E_JSON_SHAPE', () => {
    try {
      parseJsonPayload('[1,2]', { expect: 'object' });
      expect.unreachable('应当抛错');
    } catch (error) {
      expect((error as JsonPayloadError).code).toBe('E_JSON_SHAPE');
    }
    expect(parseJsonPayload('[1,2]', { expect: 'array' })).toEqual([1, 2]);
  });

  it('⑫ expect=any：对象与数组都收，取最先出现的那个', () => {
    expect(parseJsonPayload('前言 [1,2] 后记 {"a":1}', { expect: 'any' })).toEqual([1, 2]);
    expect(parseJsonPayload('前言 {"a":1} 数组 [1,2]', { expect: 'any' })).toEqual({ a: 1 });
  });

  it('tryParseJsonObject 失败返回 null，不抛', () => {
    expect(tryParseJsonObject('没有 JSON')).toBeNull();
    expect(tryParseJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it('extractJsonSlice 只取平衡的一段（后面跟着别的括号也不受影响）', () => {
    expect(extractJsonSlice('{"a":{"b":1}} 尾巴 {"c":2}')).toBe('{"a":{"b":1}}');
  });
});
