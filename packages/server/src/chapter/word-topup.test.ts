/** P1-C：字数补齐的硬约束——只增不改（此前埋在 5800 行闭包里，零测试）。 */
import { describe, expect, it, vi } from 'vitest';
import type { ChatGateway } from '@novel/ai-engine';
import { topUpChapterWords, type WordTopUpDeps, type WordTopUpInput } from './word-topup';

function gatewayOf(text: string): ChatGateway {
  return {
    streamChat: async () => ({
      text,
      usage: { tokensIn: 100, tokensOut: 500 },
      durationMs: 1_000,
      ttftMs: 100,
      finishReason: 'stop',
    }),
  } as unknown as ChatGateway;
}

function depsOf(over?: Partial<WordTopUpDeps>): {
  deps: WordTopUpDeps;
  saved: string[];
  adopted: string[];
  events: string[];
  usage: number[];
  warns: string[];
} {
  const saved: string[] = [];
  const adopted: string[] = [];
  const events: string[] = [];
  const usage: number[] = [];
  const warns: string[] = [];
  const deps: WordTopUpDeps = {
    store: {
      savePendingVersion: async (input) => {
        saved.push(input.body);
        return { id: 'pending-1' };
      },
      adopt: async (_chapterId, versionId) => {
        adopted.push(versionId);
        return null;
      },
    },
    usage: {
      record: async (input) => {
        usage.push(input.tokensOut);
        return { id: 'u1' };
      },
    },
    events: {
      record: async (input) => {
        events.push(input.name);
        return { id: 'e1' };
      },
    },
    characterNames: async () => ['沈砚'],
    warn: (message) => warns.push(message),
    ...over,
  };
  return { deps, saved, adopted, events, usage, warns };
}

function inputOf(body: string, over?: Partial<WordTopUpInput>): WordTopUpInput {
  return {
    workId: 'w1',
    chapterId: 'c1',
    generationId: 'g1',
    parentVersionId: 'v1',
    body,
    charCount: body.length,
    wordTarget: 4_000,
    gateway: gatewayOf(''),
    ...over,
  };
}

describe('topUpChapterWords', () => {
  it('缺口不足目标 15% 且不到 300 字：一次模型都不调', async () => {
    const body = '短稿。';
    const { deps, saved } = depsOf();
    const streamChat = vi.fn();
    // 已写 3800 / 目标 4000：缺口 200 < max(600, 300)，不值得再调一次大模型
    const result = await topUpChapterWords(
      inputOf(body, { gateway: { streamChat } as unknown as ChatGateway, charCount: 3_800 }),
      deps,
    );
    expect(result).toEqual({ topped: false, versionId: null, body, fromChars: 3_800, toChars: 3_800 });
    expect(streamChat).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it('正常扩写：事实超集 → 落待合并版并采纳，事件与用量各记一笔', async () => {
    const body = '沈砚走进雨里，水没过脚踝。';
    const expanded = `${body}${'雨'.repeat(300)}`;
    const { deps, saved, adopted, events, usage } = depsOf();
    const result = await topUpChapterWords(
      inputOf(body, { gateway: gatewayOf(expanded), charCount: 100 }),
      deps,
    );
    expect(result.topped).toBe(true);
    expect(result.versionId).toBe('pending-1');
    expect(saved).toHaveLength(1);
    expect(adopted).toEqual(['pending-1']);
    expect(events).toEqual(['word_topup_adopted']);
    expect(usage).toEqual([500]);
  });

  it('扩写后丢人物/数字 → 拒绝采纳，原稿不动', async () => {
    const body = '沈砚三十七岁，走进雨里。';
    // 扩写变长但把主角与年龄都改掉了
    const expanded = `${'雨'.repeat(400)}有人走进雨里。`;
    const { deps, saved, warns } = depsOf();
    const result = await topUpChapterWords(
      inputOf(body, { gateway: gatewayOf(expanded), charCount: 12 }),
      deps,
    );
    expect(result.topped).toBe(false);
    expect(saved).toEqual([]);
    expect(warns.join('|')).toContain('剧情事实');
  });

  it('扩写净增不足 200 字 → 放弃（不做同义改写式注水）', async () => {
    const body = '沈砚走进雨里。';
    const { deps, saved, warns } = depsOf();
    const result = await topUpChapterWords(
      inputOf(body, { gateway: gatewayOf(`${body}水很凉。`), charCount: 7 }),
      deps,
    );
    expect(result.topped).toBe(false);
    expect(saved).toEqual([]);
    expect(warns.join('|')).toContain('过短');
  });

  it('模型抛错 → 保留原稿，不向上抛（扩写只是增强）', async () => {
    const { deps, warns } = depsOf();
    const gateway = {
      streamChat: async () => {
        throw new Error('E_MODEL_TIMEOUT');
      },
    } as unknown as ChatGateway;
    const result = await topUpChapterWords(inputOf('沈砚走进雨里。', { gateway, charCount: 7 }), deps);
    expect(result.topped).toBe(false);
    expect(warns.join('|')).toContain('保留原稿');
  });
});
