/**
 * 全书巡检（S2-AI-06）：成功解析 / JSON 非法 / 45s 超时（用小超时模拟）都不影响章节。
 */
import { describe, expect, it } from 'vitest';

import { createFakeGateway } from '../gateway/fake-provider';
import type { ChatGateway } from '../gateway/types';
import { runFullbookAudit } from './audit';

const ISSUES = {
  issues: [
    {
      dimension: 'char',
      severity: 'warn',
      chapterNo: 5,
      quote: '她右手握刀。',
      evidence: { left: '第 2 章：左手旧伤，不能提重物。', right: '第 5 章：她右手握刀。' },
    },
  ],
  summary: '一处人物设定矛盾',
};

const BASE = {
  fileId: 'file-1',
  fromChapter: 1,
  toChapter: 10,
  chapters: [
    { chapterNo: 2, text: '林晚左手旧伤。' },
    { chapterNo: 5, text: '她右手握刀。' },
  ],
  constraintBundleHash: 'abc123',
};

describe('runFullbookAudit', () => {
  it('成功：解析 issues 与 usage，detector 由调用方标为 fullbook_llm', async () => {
    const gateway = createFakeGateway([{ text: JSON.stringify(ISSUES), tokensIn: 100, tokensOut: 50 }]);
    const result = await runFullbookAudit({ gateway, ...BASE });
    expect(result.status).toBe('completed');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.dimension).toBe('char');
    expect(result.issues[0]?.evidence.left).toContain('左手旧伤');
    expect(result.usage.tokensIn).toBe(100);
    expect(gateway.lastRequest()?.fileIds).toEqual(['file-1']);
  });

  it('JSON 非法 → skipped / E_AUDIT_INVALID（不抛错）', async () => {
    const gateway = createFakeGateway([{ text: '我觉得没什么问题。' }]);
    const result = await runFullbookAudit({ gateway, ...BASE });
    expect(result.status).toBe('skipped');
    expect(result.errorCode).toBe('E_AUDIT_INVALID');
    expect(result.issues).toEqual([]);
  });

  it('超时 → skipped / E_AUDIT_SKIPPED', async () => {
    const slow: ChatGateway = {
      provider: 'slow',
      model: 'slow-model',
      streamChat: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          text: JSON.stringify(ISSUES),
          usage: { tokensIn: 1, tokensOut: 1 },
          finishReason: 'stop',
          model: 'slow-model',
          ttftMs: null,
          durationMs: 60,
        };
      },
    };
    const result = await runFullbookAudit({ gateway: slow, ...BASE, timeoutMs: 10 });
    expect(result.status).toBe('skipped');
    expect(result.errorCode).toBe('E_AUDIT_SKIPPED');
  });

  it('模型报错 → skipped（章节状态不受影响）', async () => {
    const gateway = createFakeGateway([{ text: '', error: 'E_RATE_LIMIT' }]);
    const result = await runFullbookAudit({ gateway, ...BASE });
    expect(result.status).toBe('skipped');
    expect(result.errorCode).toBe('E_AUDIT_SKIPPED');
  });
});
