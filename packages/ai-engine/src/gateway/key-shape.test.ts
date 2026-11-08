/**
 * Key 形状体检（2026-11-03 实踩：把账单里的纯数字 API Key ID 当成 Key 值，换来 401 invalid_api_key）。
 *
 * 只钉无歧义的四种，其它形态一律放行——各家 Key 长相不同，误判比不判更烦人。
 */
import { describe, expect, it } from 'vitest';
import { inspectKeyShape } from './key-shape';

describe('inspectKeyShape', () => {
  it('纯数字 = Key ID（账单/控制台里那串编号），明确指向「以 sk- 开头的 Key 值」', () => {
    const problem = inspectKeyShape('8486233');
    expect(problem?.code).toBe('KEY_IS_ID');
    expect(problem?.message).toContain('纯数字');
    expect(problem?.message).toContain('sk-');
  });

  it('含 * / • / … = 列表里的脱敏值', () => {
    expect(inspectKeyShape('sk-ab12*cd')?.code).toBe('KEY_MASKED');
    expect(inspectKeyShape('sk-ab12…cd')?.code).toBe('KEY_MASKED');
  });

  it('中间有空白 = 粘进了换行或两列内容（报第几个字符）', () => {
    const problem = inspectKeyShape('sk-ab 12cd');
    expect(problem?.code).toBe('KEY_HAS_SPACE');
    expect(problem?.message).toContain('第 6 个字符');
  });

  it('LTAI 开头 = RAM AccessKey ID，不是模型 API Key', () => {
    expect(inspectKeyShape('LTAI5tAbCdEf')?.code).toBe('KEY_IS_ACCESSKEY');
  });

  it('正常 Key / 空 Key / 智谱 id.secret 形态都放行', () => {
    expect(inspectKeyShape('sk-1234567890abcdef1234')).toBeNull();
    expect(inspectKeyShape('')).toBeNull();
    expect(inspectKeyShape('1a2b3c4d.9f8e7d6c5b4a')).toBeNull();
  });
});
