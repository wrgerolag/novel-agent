/**
 * 拥挤场景下的裁剪顺序（24K 窗口口径，2026-10-28 预算接线之后）。
 *
 * 要钉住的是那句产品口径：**宁可少给参考书，也不裁设定**。
 * 之所以能在这里验：`buildContext` 是纯函数，拥挤与否只取决于输入 token 数，
 * 不需要真把本机模型跑起来。之前把它挂在「等本机档跑起来」后面是保守了。
 */
import { describe, expect, it } from 'vitest';
import { buildContext, ContextAssemblerError } from './assembler';
import { TRIM_ORDER } from './budget';
import type { ContextItem, ContextSources } from './types';

function item(id: string, tokens: number, content = id): ContextItem {
  return { id, content, tokens };
}

/** 24K 窗口 + 2118 输出预留（= 写满 3000 字所需，见 shared-types.estimateOutputTokensForChars）。 */
const WINDOW = 24_576;
const RESERVE = 2_118;

function crowdedSources(overrides: Partial<ContextSources> = {}): ContextSources {
  return {
    modelWindow: WINDOW,
    outputReserveTokens: RESERVE,
    // 受保护段合计 12,000：圣经 6,000 / 章纲 1,500 / 约束包 2,000 / 上一章 5,000（← 这也算进来）
    // 说明：上一章 5,000 是受保护段，和圣经一起把可用额度吃掉一大半。
    bible: Array.from({ length: 12 }, (_, i) => item(`bible-${String(i)}`, 500)),
    outline: [item('outline-1', 1_500)],
    constraint: { hash: 'cb_crowded', items: [item('constraint-1', 2_000)] },
    previousChapter: [item('prev-1', 5_000, '上一章正文')],
    promptCore: [item('prompt-1', 2_500)],
    // 可裁段：素材 1,500 / 参考书 4,000 / 样本 2,000 / 召回 3,000 / 线索 600 / 后续 300 / 摘要 3,000
    material: [item('mat-1', 800), item('mat-2', 700)],
    reference: [item('ref-1', 2_000), item('ref-2', 2_000), item('ref-3', 2_000)],
    samples: [item('sample-1', 1_000), item('sample-2', 1_000)],
    recall: [item('recall-1', 1_500), item('recall-2', 1_500)],
    threads: [item('thread-1', 300), item('thread-2', 300)],
    futurePlan: [item('future-1', 300)],
    summaryDetail: [item('summary-1', 3_000)],
    ...overrides,
  };
}

describe('24K 拥堵场景：先让材料，最后才动摘要，设定一段都不裁', () => {
  it('裁剪顺序严格等于 TRIM_ORDER，且受保护段从未进 trimLog', () => {
    const result = buildContext(crowdedSources());
    const manifest = result.manifest;
    expect(manifest.trimmed, '这个场景必须触发裁剪，否则用例测的是空气').toBe(true);
    expect(manifest.totalTokens).toBeLessThanOrEqual(manifest.usableTokens);

    const trimmedKinds = manifest.trimLog.map((event) => event.kind);
    const order = TRIM_ORDER.filter((kind) => trimmedKinds.includes(kind));
    // 第一次出现的次序必须与 TRIM_ORDER 一致（同一段可能被连裁多次，所以取首现）
    const firstAppearance = order.map((kind) => trimmedKinds.indexOf(kind));
    expect(firstAppearance).toEqual([...firstAppearance].sort((a, b) => a - b));
    expect(trimmedKinds[0], '第一刀必须落在素材上').toBe('material');

    for (const kind of ['bible', 'outline', 'constraint', 'previous_chapter', 'prompt'] as const) {
      expect(trimmedKinds, `受保护段 ${kind} 不得被裁`).not.toContain(kind);
    }
  });

  it('参考书被让出去了（整段可让出），摘要就算被动也排在它后面', () => {
    const result = buildContext(crowdedSources());
    const trimmedKinds = result.manifest.trimLog.map((e) => e.kind);
    // 整段让出后 segments 里已经没有 reference，所以断言裁剪记录而不是片段本身
    const refEvents = result.manifest.trimLog.filter((e) => e.kind === 'reference');
    expect(refEvents.length, '参考书是第二优先被让位的段，这个场景必须裁到它').toBeGreaterThan(0);
    expect(refEvents[refEvents.length - 1]?.toCount).toBe(0);
    // 摘要属最后一档：即使这次确实裁到了它，也必须在参考书之后
    expect(trimmedKinds.indexOf('summary')).toBeGreaterThan(trimmedKinds.indexOf('reference'));
  });

  it('受保护段 + 输出预留本身就超窗时，抛 E_CONTEXT_OVERFLOW 而不是静默截断', () => {
    const sources = crowdedSources({
      previousChapter: [item('prev-huge', 20_000, '一章写得像中篇')],
    });
    let caught: unknown = null;
    try {
      buildContext(sources);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ContextAssemblerError);
    expect((caught as ContextAssemblerError).code).toBe('E_CONTEXT_OVERFLOW');
    expect((caught as ContextAssemblerError).message).toContain('上下文');
  });
});
