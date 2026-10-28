/**
 * ContextAssembler v1.3 增量单测（PRD v1.3 / Pagekin 借鉴 A-01~A-05）。
 *
 * 验证四件事：
 * ① 上一章全文是「必需前驱」：入 manifest 且 trimmed=false，超限抛 E_CONTEXT_OVERFLOW；
 * ② 后续计划边界 / 活跃线索是可选段，超限时按 threads → future_plan 顺序让出；
 * ③ manifest.materialReceipts 记录每条候选的准入与删因；
 * ④ manifest.requiredKinds 标出不可裁段。
 */
import { describe, expect, it } from 'vitest';
import { buildContext, ContextAssemblerError } from './assembler';
import type { ContextItem, ContextSources } from './types';

function item(id: string, tokens: number, content = id, meta?: Record<string, unknown>): ContextItem {
  return meta === undefined ? { id, content, tokens } : { id, content, tokens, meta };
}

function baseSources(overrides: Partial<ContextSources> = {}): ContextSources {
  return {
    modelWindow: 128_000,
    bible: [item('bible-1', 4_000)],
    outline: [item('outline-1', 2_000)],
    previousChapter: [item('prev-1', 5_000, '上一章正文')],
    futurePlan: [item('future-1', 1_000, '后续计划')],
    threads: [item('thread-1', 300), item('thread-2', 300)],
    summaryDetail: [item('summary-1', 3_000)],
    recall: [item('recall-1', 1_000)],
    reference: [item('ref-1', 800)],
    samples: [item('sample-1', 1_500)],
    promptCore: [item('prompt-1', 2_000)],
    sourceIds: { previous_chapter: 'v-9', future_plan: 'L2-3', threads: 'bible-1' },
    ...overrides,
  };
}

function segment(result: ReturnType<typeof buildContext>, kind: string) {
  return result.manifest.segments.find((candidate) => candidate.kind === kind);
}

describe('① 上一章全文是必需前驱', () => {
  it('入 manifest 且不裁剪，parts 中有原文', () => {
    const result = buildContext(baseSources());
    const seg = segment(result, 'previous_chapter');
    expect(seg).toBeDefined();
    expect(seg?.trimmed).toBe(false);
    expect(seg?.sourceId).toBe('v-9');
    expect(result.parts.find((part) => part.kind === 'previous_chapter')?.content).toBe('上一章正文');
  });

  it('上一章超限时显式失败（不静默截断），hints 指明可精简', () => {
    const sources = baseSources({ previousChapter: [item('prev-huge', 120_000)] });
    let error: unknown = null;
    try {
      buildContext(sources);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ContextAssemblerError);
    const detail = (error as ContextAssemblerError).detail;
    expect((error as ContextAssemblerError).code).toBe('E_CONTEXT_OVERFLOW');
    expect(detail.hints.join(' ')).toContain('上一章全文');
  });
});

describe('② 可选段裁剪顺序', () => {
  it('超限时先裁线索；摘要只有在更晚的档位才被动（0 下限让可选段先整段让出）', () => {
    const sources = baseSources({
      bible: [item('bible-1', 20_000)],
      outline: [item('outline-1', 8_000)],
      previousChapter: [item('prev-1', 40_000)],
      futurePlan: [item('future-1', 4_000)],
      threads: Array.from({ length: 6 }, (_, i) => item(`thread-${String(i)}`, 2_000)),
      summaryDetail: Array.from({ length: 5 }, (_, i) => item(`summary-${String(i)}`, 3_000)),
      recall: Array.from({ length: 8 }, (_, i) => item(`recall-${String(i)}`, 1_500)),
      reference: Array.from({ length: 12 }, (_, i) => item(`ref-${String(i)}`, 800)),
      samples: Array.from({ length: 3 }, (_, i) => item(`sample-${String(i)}`, 1_500)),
      promptCore: [item('prompt-1', 3_000)],
    });
    const result = buildContext(sources);
    const order = result.manifest.trimLog.map((event) => event.kind);
    expect(order, '线索是最先被让出的可选段之一').toContain('threads');
    // 摘要属最后一档：它若被动过，线索一定更早被裁；反过来不成立才对（可能根本用不上裁摘要）
    if (order.includes('summary')) {
      expect(order.indexOf('threads')).toBeLessThan(order.indexOf('summary'));
    } else {
      expect(order).not.toContain('summary');
    }
    expect(result.manifest.totalTokens).toBeLessThanOrEqual(102_400);
    expect(segment(result, 'previous_chapter')?.trimmed).toBe(false);
    expect(segment(result, 'bible')?.trimmed).toBe(false);
  });
});

describe('③ 材料准入收据', () => {
  it('记录 admitted 与 omissionReason，并带 revision/hash', () => {
    const sources = baseSources({
      reference: [
        item('ref-a', 500, 'a', { revision: 'r1', contentHash: 'h1' }),
        ...Array.from({ length: 12 }, (_, i) => item(`ref-${String(i)}`, 500)),
      ],
    });
    const result = buildContext(sources);
    const receipts = result.manifest.materialReceipts ?? [];
    const admitted = receipts.find((receipt) => receipt.itemId === 'ref-a');
    expect(admitted?.admitted).toBe(true);
    expect(admitted?.revision).toBe('r1');
    expect(admitted?.contentHash).toBe('h1');
    const dropped = receipts.find((receipt) => receipt.itemId === 'ref-11');
    expect(dropped?.admitted).toBe(false);
    expect(dropped?.omissionReason).toBe('max-count');
  });
});

describe('④ 必需段清单', () => {
  it('requiredKinds 含上一章全文，不含可选项', () => {
    const result = buildContext(baseSources());
    expect(result.manifest.requiredKinds).toContain('previous_chapter');
    expect(result.manifest.requiredKinds).toContain('bible');
    expect(result.manifest.requiredKinds).not.toContain('threads');
    expect(result.manifest.requiredKinds).not.toContain('future_plan');
  });
});
