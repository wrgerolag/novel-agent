/**
 * 单章字数定向扩写（从 `chapter/runtime.ts` 搬出，P1-C）。
 *
 * 为什么单独成文件：它是主笔之后第二贵的模型调用（一次完整重写整章），
 * 却一直埋在 5800 行的 runtime 闭包里，没有一行测试。搬出来之后依赖变成显式参数，
 * 「剧情事实只增不减」这条硬约束才测得到。
 *
 * 触发：实写字数 < 目标 × 85%；校验：扩写前的人物/事件/数字必须是扩写后的子集，
 * 且净增 ≥200 CJK 字；通过即落待合并版并自动采纳（与手动采纳同一条路径）。
 */
'use strict';

import { countCjk, extractPlotFacts, type ChatGateway } from '@novel/ai-engine';
import { estimateOutputTokensForChars } from '@novel/shared-types';

/** 只要这三件事的窄接口：便于用假存储测「事实超集」这条不变量。 */
export interface WordTopUpStore {
  savePendingVersion(input: {
    chapterId: string;
    body: string;
    origin: 'ai';
    parentVersionId: string;
    generationId: string;
  }): Promise<{ id: string }>;
  adopt(chapterId: string, versionId: string): Promise<unknown>;
}

export interface WordTopUpUsage {
  record(input: {
    workId: string;
    chapterId?: string;
    generationId?: string;
    role: 'writer';
    mode: 'byok';
    tokensIn: number;
    tokensOut: number;
    costMicro: bigint;
  }): Promise<unknown>;
}

export interface WordTopUpEvents {
  record(input: {
    name: 'word_topup_adopted';
    workId: string;
    chapterId: string;
    props: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface WordTopUpDeps {
  readonly store: WordTopUpStore;
  readonly usage: WordTopUpUsage;
  readonly events: WordTopUpEvents;
  /** 设定圣经里的人物名，用于事实集比对；取不到就返回空数组。 */
  readonly characterNames: () => Promise<readonly string[]>;
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
}

export interface WordTopUpInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly generationId: string;
  readonly parentVersionId: string;
  readonly body: string;
  readonly charCount: number;
  readonly wordTarget: number;
  readonly gateway: ChatGateway;
}

export interface WordTopUpResult {
  readonly topped: boolean;
  readonly versionId: string | null;
  readonly body: string;
  readonly fromChars: number;
  readonly toChars: number;
}

const SYSTEM_PROMPT = [
  '你是小说扩写器。任务：在不改变剧情与场景顺序的前提下扩写这一章——只增不改。',
  '硬性约束：',
  '① 保留原稿全部句子与情节（允许微调衔接词），新增内容插在语义节点处；',
  '② 新增方向（按缺口选用）：人物内心活动的具体化、环境与感官细节、动作的分解过程、配角的真实反应、对话的潜台词与微表情；',
  '③ 禁止：重复句、空行、标点填充、总结性注水、改变任何事实与数字；',
  '④ 新增后全文必须像同一位作者一次写成的，风格与原稿完全一致；',
  '⑤ 只输出扩写后的完整正文，不要解释、不要 markdown 围栏。',
].join('\n');

const UNCHANGED = (input: WordTopUpInput): WordTopUpResult => ({
  topped: false,
  versionId: null,
  body: input.body,
  fromChars: input.charCount,
  toChars: input.charCount,
});

export async function topUpChapterWords(
  input: WordTopUpInput,
  deps: WordTopUpDeps,
): Promise<WordTopUpResult> {
  // 缺口不足目标 15% 且不到 300 字时不值得再调一次大模型
  const gap = input.wordTarget - input.charCount;
  if (gap < Math.max(input.wordTarget * 0.15, 300)) return UNCHANGED(input);

  const characterNames = await deps.characterNames();
  const factsBefore = extractPlotFacts(input.body, characterNames);
  try {
    const result = await input.gateway.streamChat({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: `当前正文 ${String(input.charCount)} 字（目标 ${String(input.wordTarget)} 字，至少扩到 ${String(Math.round(input.wordTarget * 0.85))} 字以上）。缺口偏大时优先补场景密度：把叙述里「一句话带过」的关键冲突展开成动作与对话。\n\n正文：\n${input.body}`,
        },
      ],
      temperature: 0.5,
      maxTokens: estimateOutputTokensForChars(input.wordTarget + 800),
    });
    const expanded = result.text.trim();
    // 净增不足 200 字等于白跑一次：宁可保留原稿，也不要把同一段话换个说法
    if (countCjk(expanded) < input.charCount + 200) {
      deps.warn('字数扩写产出过短，放弃采纳', {
        chapterId: input.chapterId,
        from: input.charCount,
        to: countCjk(expanded),
      });
      return UNCHANGED(input);
    }
    const factsAfter = extractPlotFacts(expanded, characterNames);
    const superset =
      factsBefore.characters.every((name) => factsAfter.characters.includes(name)) &&
      factsBefore.events.every((event) => factsAfter.events.includes(event)) &&
      factsBefore.numbers.every((num) => factsAfter.numbers.includes(num));
    if (!superset) {
      deps.warn('字数扩写改变/丢失剧情事实，放弃采纳', { chapterId: input.chapterId });
      return UNCHANGED(input);
    }
    const pending = await deps.store.savePendingVersion({
      chapterId: input.chapterId,
      body: expanded,
      origin: 'ai',
      parentVersionId: input.parentVersionId,
      generationId: input.generationId,
    });
    await deps.store.adopt(input.chapterId, pending.id);
    const toChars = countCjk(expanded);
    await deps.events
      .record({
        name: 'word_topup_adopted',
        workId: input.workId,
        chapterId: input.chapterId,
        props: { fromChars: input.charCount, toChars, target: input.wordTarget },
      })
      .catch(() => undefined);
    // 扩写是实打实的模型输出：挂在原 generation 下补记一笔用量（缺了会低估成本看板）。
    await deps.usage
      .record({
        workId: input.workId,
        chapterId: input.chapterId,
        generationId: input.generationId,
        role: 'writer',
        mode: 'byok',
        tokensIn: result.usage.tokensIn,
        tokensOut: result.usage.tokensOut,
        costMicro: 0n,
      })
      .catch(() => undefined);
    return { topped: true, versionId: pending.id, body: expanded, fromChars: input.charCount, toChars };
  } catch (error: unknown) {
    deps.warn('字数扩写失败（保留原稿）', {
      chapterId: input.chapterId,
      err: error instanceof Error ? error.message : String(error),
    });
    return UNCHANGED(input);
  }
}
