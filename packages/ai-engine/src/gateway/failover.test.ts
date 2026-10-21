/**
 * 故障切换单测（S2-AI-01 / EX-04）：
 * - 主模型 500 重试 3 次 → 备用第 1 次成功 → 共 4 次尝试、attempt_no 递增；
 * - 不可重试错误（Key 无效）不重试，直接换备用；
 * - 已上屏 token 后失败 → 不重试（防重复文本）；
 * - 全部失败 → 抛最后一个错误。
 */
import { describe, expect, it } from 'vitest';

import { createFailoverGateway, isRetryableModelError, type FailoverAttempt } from './failover';
import { ModelGatewayError } from './errors';
import { createFakeGateway } from './fake-provider';

function collector(): { attempts: FailoverAttempt[]; switches: number[] } {
  return { attempts: [], switches: [] };
}

const TEXT = '雨落在旧档案馆的瓦上。';

describe('createFailoverGateway', () => {
  it('主模型 500 ×3 → 备用成功：4 次尝试、attempt_no=1..4、记录一次切换', async () => {
    const primary = createFakeGateway([
      { text: '', error: 'E_UPSTREAM' },
      { text: '', error: 'E_UPSTREAM' },
      { text: '', error: 'E_UPSTREAM' },
    ]);
    const backup = createFakeGateway([{ text: TEXT }]);
    const sink = collector();
    const gateway = createFailoverGateway({
      candidates: [
        { gateway: primary, modelId: 'm-primary', modelName: 'deepseek-flash' },
        { gateway: backup, modelId: 'm-backup', modelName: 'deepseek-v4-pro' },
      ],
      retryDelayMs: 0,
      onAttempt: (attempt) => {
        sink.attempts.push(attempt);
      },
      onSwitch: (info) => {
        sink.switches.push(info.attemptNo);
      },
    });

    const result = await gateway.streamChat({ messages: [{ role: 'user', content: '写' }] });
    expect(result.text).toBe(TEXT);
    expect(gateway.lastUsed()?.modelId).toBe('m-backup');
    expect(gateway.switched()).toBe(true);
    expect(primary.calls()).toBe(3);
    expect(backup.calls()).toBe(1);
    expect(sink.attempts.map((attempt) => attempt.attemptNo)).toEqual([1, 2, 3, 4]);
    expect(sink.attempts.map((attempt) => attempt.ok)).toEqual([false, false, false, true]);
    expect(sink.attempts.map((attempt) => attempt.modelId)).toEqual([
      'm-primary',
      'm-primary',
      'm-primary',
      'm-backup',
    ]);
    expect(sink.switches).toEqual([4]);
  });

  it('不可重试错误（Key 无效）不重试，直接切备用', async () => {
    const primary = createFakeGateway([{ text: '', error: 'E_KEY_INVALID' }]);
    const backup = createFakeGateway([{ text: TEXT }]);
    const gateway = createFailoverGateway({
      candidates: [
        { gateway: primary, modelId: 'm1', modelName: 'a' },
        { gateway: backup, modelId: 'm2', modelName: 'b' },
      ],
      retryDelayMs: 0,
    });
    const result = await gateway.streamChat({ messages: [{ role: 'user', content: '写' }] });
    expect(result.text).toBe(TEXT);
    expect(primary.calls()).toBe(1);
    expect(gateway.attemptCount()).toBe(2);
  });

  it('已上屏 token 后失败 → 不重试（否则前端文本重复）', async () => {
    const primary = createFakeGateway([{ text: TEXT, truncateAt: 4 }]);
    const backup = createFakeGateway([{ text: '备用正文' }]);
    const gateway = createFailoverGateway({
      candidates: [
        { gateway: primary, modelId: 'm1', modelName: 'a' },
        { gateway: backup, modelId: 'm2', modelName: 'b' },
      ],
      retryDelayMs: 0,
    });
    await expect(
      gateway.streamChat({ messages: [{ role: 'user', content: '写' }] }),
    ).rejects.toMatchObject({ code: 'E_STREAM_TRUNCATED' });
    expect(primary.calls()).toBe(1);
    expect(backup.calls()).toBe(0);
    expect(gateway.attemptCount()).toBe(1);
  });

  it('全部候选失败 → 抛最后一个错误；每模型各 3 次', async () => {
    const turns = Array.from({ length: 3 }, () => ({ text: '', error: 'E_MODEL_TIMEOUT' as const }));
    const primary = createFakeGateway(turns);
    const backup = createFakeGateway(turns);
    const gateway = createFailoverGateway({
      candidates: [
        { gateway: primary, modelId: 'm1', modelName: 'a' },
        { gateway: backup, modelId: 'm2', modelName: 'b' },
      ],
      retryDelayMs: 0,
    });
    await expect(
      gateway.streamChat({ messages: [{ role: 'user', content: '写' }] }),
    ).rejects.toMatchObject({ code: 'E_MODEL_TIMEOUT' });
    expect(gateway.attemptCount()).toBe(6);
    expect(gateway.lastUsed()).toBeNull();
  });

  it('maxAttemptsPerModel 可配；空候选给出明确错误', async () => {
    const primary = createFakeGateway([
      { text: '', error: 'E_RATE_LIMIT' },
      { text: '', error: 'E_RATE_LIMIT' },
    ]);
    const backup = createFakeGateway([{ text: TEXT }]);
    const gateway = createFailoverGateway({
      candidates: [
        { gateway: primary, modelId: 'm1', modelName: 'a' },
        { gateway: backup, modelId: 'm2', modelName: 'b' },
      ],
      maxAttemptsPerModel: 2,
      retryDelayMs: 0,
    });
    const result = await gateway.streamChat({ messages: [{ role: 'user', content: '写' }] });
    expect(result.text).toBe(TEXT);
    expect(gateway.attemptCount()).toBe(3);

    const empty = createFailoverGateway({ candidates: [] });
    await expect(
      empty.streamChat({ messages: [{ role: 'user', content: '写' }] }),
    ).rejects.toThrow('没有可用的模型候选');
  });

  it('错误码可重试判定：限流/超时/上游/截断可重试，Key 无效不可重试', () => {
    expect(isRetryableModelError('E_RATE_LIMIT')).toBe(true);
    expect(isRetryableModelError('E_MODEL_TIMEOUT')).toBe(true);
    expect(isRetryableModelError('E_UPSTREAM')).toBe(true);
    expect(isRetryableModelError('E_STREAM_TRUNCATED')).toBe(true);
    expect(isRetryableModelError('E_KEY_INVALID')).toBe(false);
    expect(isRetryableModelError(null)).toBe(false);
    expect(new ModelGatewayError('E_UPSTREAM', 'x').httpStatus).toBe(502);
  });
});
