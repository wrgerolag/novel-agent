/**
 * PromptAssembler 单测（S1-AI-06 验收①②）：
 * - 同输入两次 → 同 bundleHash/cachePrefixHash；
 * - 层 content 改动 / 层顺序调整 / 参数改动 → bundleHash 必变；
 * - 稳定前缀 hash 只受稳定层影响；动态层变化不影响 cachePrefixHash；
 * - 稳定前缀必须连续在前；预算报告与 token 估算。
 */
import { describe, expect, it } from 'vitest';
import {
  assemblePrompt,
  canonicalJson,
  estimatePromptTokens,
  PromptAssemblyError,
  PromptAssembler,
  type PromptAssembleInput,
  type PromptLayerInputs,
} from './assembler';

function baseLayers(): PromptLayerInputs {
  return {
    L1: { versionId: 'v1-l1', content: 'L1 系统提示：只写当前章节。' },
    L2: { versionId: 'v1-l2', content: 'L2 风格档案：平均句长 18 字。' },
    L5: { versionId: 'v1-l5', content: 'L5 负面清单：避免套话。' },
    // S-06 之后样本走上下文的 sample 段，默认层里不再有 L3
    L4: { versionId: 'v1-l4', content: 'L4 任务：写第 3 章。' },
  };
}

function baseInput(overrides: Partial<PromptAssembleInput> = {}): PromptAssembleInput {
  return {
    taskKind: 'chapter_draft',
    layers: baseLayers(),
    vars: { temperature: 0.7, pov: 'third' },
    budget: { window: 128_000, reservedTokens: 10_000 },
    ...overrides,
  };
}

describe('S2-QA-07 ① 缓存前缀稳定性', () => {
  it('稳定输入连续 10 次 cachePrefixHash 一致', () => {
    const hashes = Array.from({ length: 10 }, () => assemblePrompt(baseInput()).cachePrefixHash);
    expect(new Set(hashes).size).toBe(1);
  });

  it('只改 L5 → cachePrefixHash 必变（L5 属稳定前缀）', () => {
    const before = assemblePrompt(baseInput());
    const layers = baseLayers();
    layers.L5 = { versionId: 'v2-l5', content: 'L5 负面清单：避免套话与总结句。' };
    const after = assemblePrompt(baseInput({ layers }));
    expect(after.cachePrefixHash).not.toBe(before.cachePrefixHash);
    expect(after.bundleHash).not.toBe(before.bundleHash);
  });
});

describe('① 确定性哈希', () => {
  it('同输入两次 → bundleHash/cachePrefixHash/text/tokens 完全一致', () => {
    const a = assemblePrompt(baseInput());
    const b = new PromptAssembler().assemble(baseInput());
    expect(b.bundleHash).toBe(a.bundleHash);
    expect(b.cachePrefixHash).toBe(a.cachePrefixHash);
    expect(b.text).toBe(a.text);
    expect(b.tokens).toBe(a.tokens);
    expect(b.segments).toEqual(a.segments);
  });

  it('动态层 content 改动 → bundleHash 变、cachePrefixHash 不变', () => {
    const a = assemblePrompt(baseInput());
    const b = assemblePrompt(
      baseInput({
        layers: {
          ...baseLayers(),
          L4: { versionId: 'v1-l4', content: 'L4 任务：写第 4 章。' },
        },
      }),
    );
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(b.cachePrefixHash).toBe(a.cachePrefixHash);
  });

  it('稳定层 content 改动 → bundleHash 与 cachePrefixHash 都变', () => {
    const a = assemblePrompt(baseInput());
    const b = assemblePrompt(
      baseInput({
        layers: {
          ...baseLayers(),
          L2: { versionId: 'v1-l2', content: 'L2 风格档案：平均句长 22 字。' },
        },
      }),
    );
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(b.cachePrefixHash).not.toBe(a.cachePrefixHash);
  });

  it('versionId 改动（content 不变）→ bundleHash 变、cachePrefixHash 不变', () => {
    const a = assemblePrompt(baseInput());
    const b = assemblePrompt(
      baseInput({
        layers: {
          ...baseLayers(),
          L4: { versionId: 'v2-l4', content: baseLayers().L4?.content ?? '' },
        },
      }),
    );
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(b.cachePrefixHash).toBe(a.cachePrefixHash);
  });

  it('动态层顺序调整（L6/L4 互换）→ bundleHash 变、cachePrefixHash 不变', () => {
    const a = assemblePrompt(baseInput());
    const b = assemblePrompt(
      baseInput({
        layers: {
          ...baseLayers(),
          L6: { versionId: 'v1-l6', content: 'L6 检测：句长分布。' },
        },
        order: ['L1', 'L2', 'L5', 'L6', 'L4'],
      }),
    );
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(b.cachePrefixHash).toBe(a.cachePrefixHash);
    expect(b.segments.map((segment) => segment.key)).toEqual(['L1', 'L2', 'L5', 'L6', 'L4']);
  });

  it('S-06：L3 已退出默认装配，显式 order 仍是 A/B 逃生口', () => {
    const withL3 = { ...baseLayers(), L3: { versionId: 'v1-l3', content: 'L3 样本：雨落在瓦上。' } };
    // 默认路径直接给出可操作的解释，而不是「层数不匹配」
    expect(() => assemblePrompt(baseInput({ layers: withL3 }))).toThrowError(/已退出默认提示词装配/u);
    // 显式声明顺序时仍可用（历史数据/对照实验）
    const bundle = assemblePrompt(
      baseInput({ layers: withL3, order: ['L1', 'L2', 'L5', 'L4', 'L3'] }),
    );
    expect(bundle.segments.map((segment) => segment.key)).toEqual(['L1', 'L2', 'L5', 'L4', 'L3']);
  });

  it('稳定层顺序调整（L1/L2 互换）→ bundleHash 与 cachePrefixHash 都变', () => {
    const a = assemblePrompt(baseInput());
    const b = assemblePrompt(
      baseInput({
        order: ['L2', 'L1', 'L5', 'L4'],
      }),
    );
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(b.cachePrefixHash).not.toBe(a.cachePrefixHash);
  });

  it('参数（vars）改动 → bundleHash 变、cachePrefixHash 不变', () => {
    const a = assemblePrompt(baseInput());
    const b = assemblePrompt(baseInput({ vars: { temperature: 0.5, pov: 'third' } }));
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(b.cachePrefixHash).toBe(a.cachePrefixHash);
  });

  it('预算参数与 taskKind 改动 → bundleHash 变、cachePrefixHash 不变', () => {
    const a = assemblePrompt(baseInput());
    const b = assemblePrompt(baseInput({ budget: { window: 64_000, reservedTokens: 10_000 } }));
    const c = assemblePrompt(baseInput({ taskKind: 'outline' }));
    expect(b.bundleHash).not.toBe(a.bundleHash);
    expect(c.bundleHash).not.toBe(a.bundleHash);
    expect(b.cachePrefixHash).toBe(a.cachePrefixHash);
    expect(c.cachePrefixHash).toBe(a.cachePrefixHash);
  });
});

describe('② 装配顺序与稳定前缀', () => {
  it('默认顺序：L1→L2→L5→L4；稳定层连续在前', () => {
    const bundle = assemblePrompt(baseInput());
    expect(bundle.segments.map((segment) => segment.key)).toEqual(['L1', 'L2', 'L5', 'L4']);
    expect(bundle.segments.map((segment) => segment.stable)).toEqual([true, true, true, false]);
    expect(bundle.segments.map((segment) => segment.cacheable)).toEqual([true, true, true, false]);
    expect(bundle.text.indexOf('L1')).toBeLessThan(bundle.text.indexOf('L2'));
    expect(bundle.text.indexOf('L2')).toBeLessThan(bundle.text.indexOf('L5'));
    expect(bundle.text.indexOf('L5')).toBeLessThan(bundle.text.indexOf('L4'));
  });

  it('worldview 属于稳定前缀，位于 L5 与 L4 之间', () => {
    const bundle = assemblePrompt(
      baseInput({
        layers: {
          ...baseLayers(),
          worldview: { versionId: 'w-v1', content: '世界观摘要：长街在雨里。' },
        },
      }),
    );
    expect(bundle.segments.map((segment) => segment.key)).toEqual([
      'L1',
      'L2',
      'L5',
      'worldview',
      'L4',
    ]);
    expect(bundle.segments.find((segment) => segment.key === 'worldview')?.stable).toBe(true);
    const changed = assemblePrompt(
      baseInput({
        layers: {
          ...baseLayers(),
          worldview: { versionId: 'w-v1', content: '世界观摘要：长街在雪里。' },
        },
      }),
    );
    expect(changed.cachePrefixHash).not.toBe(bundle.cachePrefixHash);
  });

  it('textStart/textEnd 精确切出层内容', () => {
    const bundle = assemblePrompt(baseInput());
    for (const segment of bundle.segments) {
      const layer = baseLayers()[segment.key as keyof PromptLayerInputs];
      expect(bundle.text.slice(segment.textStart, segment.textEnd)).toBe(layer?.content);
    }
  });

  it('动态层插到稳定层之前 → E_PROMPT_ORDER_INVALID', () => {
    expect(() => assemblePrompt(baseInput({ order: ['L3', 'L1', 'L2', 'L5', 'L4'] }))).toThrowError(
      PromptAssemblyError,
    );
    try {
      assemblePrompt(baseInput({ order: ['L3', 'L1', 'L2', 'L5', 'L4'] }));
    } catch (error) {
      expect((error as PromptAssemblyError).code).toBe('E_PROMPT_ORDER_INVALID');
      expect((error as PromptAssemblyError).httpStatus).toBe(400);
    }
  });

  it('order 漏层 / 重复层 → E_PROMPT_ORDER_INVALID', () => {
    expect(() => assemblePrompt(baseInput({ order: ['L1', 'L2', 'L5'] }))).toThrowError(
      /必须包含且只包含/,
    );
    expect(() =>
      assemblePrompt(baseInput({ order: ['L1', 'L2', 'L5', 'L4', 'L4'] })),
    ).toThrowError(/必须包含且只包含|重复/);
  });

  it('稳定层 cacheable=false / 动态层 cacheable=true → E_PROMPT_LAYER_INVALID', () => {
    expect(() =>
      assemblePrompt(
        baseInput({
          layers: { ...baseLayers(), L1: { versionId: 'v', content: 'x', cacheable: false } },
        }),
      ),
    ).toThrowError(/稳定层/);
    expect(() =>
      assemblePrompt(
        baseInput({
          layers: { ...baseLayers(), L4: { versionId: 'v', content: 'x', cacheable: true } },
        }),
      ),
    ).toThrowError(/动态层/);
  });
});

describe('③ 预算报告、token 与规范化 JSON', () => {
  it('预算报告：80% 窗口减输出预留；used/ratio/fits', () => {
    const bundle = assemblePrompt(baseInput());
    expect(bundle.budgetReport).not.toBeNull();
    expect(bundle.budgetReport?.window).toBe(128_000);
    expect(bundle.budgetReport?.reservedTokens).toBe(10_000);
    expect(bundle.budgetReport?.usableTokens).toBe(92_400);
    expect(bundle.budgetReport?.usedTokens).toBe(bundle.tokens);
    expect(bundle.budgetReport?.ratio).toBeCloseTo(bundle.tokens / 128_000, 12);
    expect(bundle.budgetReport?.fits).toBe(true);
  });

  it('极小窗口 → 抛 E_PROMPT_BUDGET_EXCEEDED（S-03：必需项装不进窗口不能静默）', () => {
    expect(() => assemblePrompt(baseInput({ budget: { window: 100 } }))).toThrowError(
      /超出可用/u,
    );
    try {
      assemblePrompt(baseInput({ budget: { window: 100 } }));
    } catch (error) {
      const failure = error as PromptAssemblyError;
      expect(failure.code).toBe('E_PROMPT_BUDGET_EXCEEDED');
      expect(failure.httpStatus).toBe(409);
      expect(failure.details['overflowTokens']).toBeGreaterThan(0);
    }
  });

  it('onOverflow=report 时只报告不抛（给「先量后裁」的调用点留口）', () => {
    const bundle = assemblePrompt(
      baseInput({ budget: { window: 100 }, onOverflow: 'report' }),
    );
    expect(bundle.budgetReport?.fits).toBe(false);
  });

  it('注入 estimate 后，bundle.tokens 与各段 token 之和用同一把尺子', () => {
    const estimate = (text: string): number => Array.from(text).length * 2;
    const bundle = assemblePrompt(baseInput({ estimate, budget: { window: 100_000 } }));
    const sum = bundle.segments.reduce((total, segment) => total + segment.tokens, 0);
    // 差值只应来自段间分隔符 "\n\n"：同一把尺子下它是可精确算出的，不是「大约」
    const separatorCost = estimate('\n\n');
    expect(bundle.tokens - sum).toBe((bundle.segments.length - 1) * separatorCost);
    expect(bundle.budgetReport?.usedTokens).toBe(bundle.tokens);
  });

  it('无预算时 budgetReport=null', () => {
    const bundle = assemblePrompt(baseInput({ budget: undefined }));
    expect(bundle.budgetReport).toBeNull();
  });

  it('estimatePromptTokens = ceil(码点数 × 1.7)', () => {
    expect(estimatePromptTokens('雨夜')).toBe(4);
    expect(estimatePromptTokens('😀')).toBe(2);
  });

  it('canonicalJson 对对象 key 排序、数组保序', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 }, list: [2, 1] })).toBe(
      '{"a":{"c":3,"d":2},"b":1,"list":[2,1]}',
    );
  });

  it('空 content/versionId/无层 → E_PROMPT_LAYER_INVALID', () => {
    expect(() =>
      assemblePrompt(
        baseInput({ layers: { ...baseLayers(), L1: { versionId: 'v', content: '' } } }),
      ),
    ).toThrowError(/内容为空/);
    expect(() =>
      assemblePrompt(
        baseInput({ layers: { ...baseLayers(), L1: { versionId: ' ', content: 'x' } } }),
      ),
    ).toThrowError(/versionId/);
    expect(() => assemblePrompt(baseInput({ layers: {} }))).toThrowError(/至少提供一个/);
  });
});
