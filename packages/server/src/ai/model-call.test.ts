/**
 * 模型调用出口（超时 / 取消 / 计量 / 事件）。
 *
 * 这三件事原来在辅助调用上全都没有：没有超时（唯一的 40s 常量是死代码）、
 * 不看取消（任务取消了照烧）、不记账（成本看板对大纲族完全瞎）。
 * 用假网关钉住四条语义，不碰真实网络。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  callModel,
  ModelCallCancelledError,
  ModelCallTimeoutError,
  MODEL_CALL_TIMEOUT_MS,
  type ModelCallHooks,
} from './model-call';

const REQUEST = { messages: [{ role: 'user' as const, content: '写' }] };

function gatewayResolving(delayMs = 0): {
  provider: string;
  model: string;
  streamChat: ReturnType<typeof vi.fn>;
} {
  return {
    provider: 'fake',
    model: 'fake-model',
    streamChat: vi.fn(async () => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return {
        text: '好',
        finishReason: 'stop',
        usage: { tokensIn: 12, tokensOut: 34, cacheHitInputTokens: 5 },
      };
    }),
  };
}

function hooksOf(overrides: Partial<ModelCallHooks> = {}): ModelCallHooks & {
  readonly events: { level: string; message: string }[];
  readonly usages: { tokensIn: number; tokensOut: number; cacheHitInputTokens: number }[];
} {
  const events: { level: string; message: string }[] = [];
  const usages: { tokensIn: number; tokensOut: number; cacheHitInputTokens: number }[] = [];
  return {
    scene: 'test_scene',
    onEvent: (event) => events.push({ level: event.level, message: event.message }),
    recordUsage: async (usage) => {
      usages.push(usage);
    },
    events,
    usages,
    ...overrides,
  };
}

describe('① 正常调用：计量与完成事件都发生', () => {
  it('把 usage 原样交给记账方（含缓存命中），并记一条 info 完成事件', async () => {
    const gateway = gatewayResolving();
    const hooks = hooksOf();
    const result = await callModel(gateway as never, REQUEST, hooks);
    expect(result.text).toBe('好');
    expect(hooks.usages).toEqual([{ tokensIn: 12, tokensOut: 34, cacheHitInputTokens: 5 }]);
    expect(hooks.events.some((event) => event.level === 'info' && event.message.includes('完成'))).toBe(true);
  });

  it('默认超时是 60s（与主笔同档），可被场景覆写', async () => {
    expect(MODEL_CALL_TIMEOUT_MS).toBe(60_000);
  });
});

describe('② 超时', () => {
  it('到点抛 E_MODEL_TIMEOUT，并带 warn 事件与毫秒数', async () => {
    const gateway = gatewayResolving(200);
    const hooks = hooksOf({ timeoutMs: 20 });
    await expect(callModel(gateway as never, REQUEST, hooks)).rejects.toBeInstanceOf(ModelCallTimeoutError);
    expect(hooks.usages).toHaveLength(0);
    const warn = hooks.events.find((event) => event.level === 'warn');
    expect(warn?.message).toContain('test_scene');
  });

  it('场景没传超时时沿用网关自带超时（本机主笔 30 分钟配置不再被 60s 压掉）', async () => {
    // 网关按 capabilities.timeout_ms 装配时会把该值挂在 gateway.timeoutMs 上；
    // 这里用 30ms 验证「取的是网关值」而不是 60s 兜底。
    const gateway = { ...gatewayResolving(200), timeoutMs: 30 };
    const error = await callModel(gateway as never, REQUEST, hooksOf()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelCallTimeoutError);
    expect((error as Error).message).toContain('30ms');
  });

  it('场景显式覆盖优先于网关自带超时（收紧也生效）', async () => {
    const gateway = { ...gatewayResolving(200), timeoutMs: 5_000 };
    await expect(
      callModel(gateway as never, REQUEST, hooksOf({ timeoutMs: 20 })),
    ).rejects.toBeInstanceOf(ModelCallTimeoutError);
  });
});

describe('③ 取消是协作式的（库里状态变了，不是内存信号）', () => {
  it('调用前已取消 → 一次模型都不调', async () => {
    const gateway = gatewayResolving();
    await expect(
      callModel(gateway as never, REQUEST, hooksOf({ isCancelled: async () => true })),
    ).rejects.toBeInstanceOf(ModelCallCancelledError);
    expect(gateway.streamChat).not.toHaveBeenCalled();
  });

  it('返回时发现任务已取消 → 结果按取消处理，且不记账', async () => {
    const gateway = gatewayResolving();
    let calls = 0;
    const hooks = hooksOf({
      isCancelled: async () => {
        calls += 1;
        return calls > 1; // 调用前 false，返回后 true
      },
    });
    await expect(callModel(gateway as never, REQUEST, hooks)).rejects.toBeInstanceOf(ModelCallCancelledError);
    expect(hooks.usages).toHaveLength(0);
  });
});

describe('④ 记账失败不影响文本', () => {
  it('recordUsage 抛错时照常返回结果，并记一条 error 事件（钱已经花了，不能把文本丢掉）', async () => {
    const gateway = gatewayResolving();
    const hooks = hooksOf({
      recordUsage: async () => {
        throw new Error('账本写不进去');
      },
    });
    const result = await callModel(gateway as never, REQUEST, hooks);
    expect(result.text).toBe('好');
    expect(hooks.events.some((event) => event.level === 'error' && event.message.includes('记账失败'))).toBe(true);
  });
});

describe('⑤ 上游失败', () => {
  it('网关抛错时原样上抛，并记 error 事件（带场景名）', async () => {
    const gateway = {
      provider: 'fake',
      model: 'fake-model',
      streamChat: vi.fn(async () => {
        throw new Error('连接被拒绝');
      }),
    };
    const hooks = hooksOf();
    await expect(callModel(gateway as never, REQUEST, hooks)).rejects.toThrow(/连接被拒绝/u);
    expect(hooks.usages).toHaveLength(0);
    expect(hooks.events.find((event) => event.level === 'error')?.message).toContain('test_scene');
  });
});
