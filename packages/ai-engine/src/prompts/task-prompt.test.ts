/**
 * P1-E：任务提示词解析钩子的三条硬口径。
 * 1. 未注入 resolver → 一律回落模块内常量（行为与迁移前逐字一致）；
 * 2. resolver 返回 null / 空串 → 仍然回落（库里有空行不该把提示词变空）；
 * 3. resolver 抛错 → 回落并回调一次错误，不打断任务。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasTaskPromptResolver, resolveTaskPrompt, setTaskPromptResolver } from './task-prompt';

afterEach(() => {
  setTaskPromptResolver(null);
});

describe('resolveTaskPrompt', () => {
  it('未注入时回落常量', async () => {
    expect(hasTaskPromptResolver()).toBe(false);
    await expect(resolveTaskPrompt('T.memory_extract', '内置常量')).resolves.toEqual({
      content: '内置常量',
      versionId: null,
    });
  });

  it('注入后取库里的当前版本', async () => {
    setTaskPromptResolver(async (key) =>
      key === 'T.memory_extract' ? { content: '库里的版本', versionId: 'v9' } : null,
    );
    await expect(resolveTaskPrompt('T.memory_extract', '内置常量')).resolves.toEqual({
      content: '库里的版本',
      versionId: 'v9',
    });
    // 库里没有这个 key → 回落
    await expect(resolveTaskPrompt('T.audit', '兜底')).resolves.toEqual({ content: '兜底', versionId: null });
  });

  it('空内容视同缺失，不把提示词变成空串', async () => {
    setTaskPromptResolver(async () => ({ content: '   ', versionId: 'v1' }));
    await expect(resolveTaskPrompt('T.llm_checker', '兜底')).resolves.toEqual({
      content: '兜底',
      versionId: null,
    });
  });

  it('resolver 抛错只回落并记一次，不抛给调用方', async () => {
    const onError = vi.fn();
    setTaskPromptResolver(async () => {
      throw new Error('库挂了');
    }, onError);
    await expect(resolveTaskPrompt('T.fullbook_audit', '兜底')).resolves.toEqual({
      content: '兜底',
      versionId: null,
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('清除注入后恢复回落（避免测试之间互相污染）', async () => {
    setTaskPromptResolver(async () => ({ content: '库', versionId: 'v1' }));
    setTaskPromptResolver(null);
    expect(hasTaskPromptResolver()).toBe(false);
    await expect(resolveTaskPrompt('T.x', '兜底')).resolves.toEqual({ content: '兜底', versionId: null });
  });
});
