/**
 * ContextAssembler v1 单测（S1-AI-05 验收）：
 * ① 128k 窗口 manifest 总量 ≤80%；
 * ② 超限按「参考书→样本→召回→摘要」裁剪，圣经/章纲 trimmed=false；
 * ③ 极限超限抛 E_CONTEXT_OVERFLOW，模型调用计数 0；
 * ④ 裁剪后 warning code=E_CONTEXT_COMPRESSED（样本另发 E_STYLE_SAMPLES_TRIMMED）；
 * ⑤ token 估算/校准、缓存位、memory_degraded、manifest 结构。
 */
import { describe, expect, it } from 'vitest';
import { BUDGET_SPECS, scaleBudget } from './budget';
import {
  buildContext,
  ContextAssembler,
  ContextAssemblerError,
  toSseWarningFrames,
} from './assembler';
import { calibrateTokenRatio, countChars, estimateTokens } from './token-estimator';
import type { ContextItem, ContextSources } from './types';

function item(id: string, tokens: number, content = id): ContextItem {
  return { id, content, tokens };
}

function items(prefix: string, count: number, tokens: number): ContextItem[] {
  return Array.from({ length: count }, (_, index) => item(`${prefix}-${String(index)}`, tokens));
}

function baseSources(overrides: Partial<ContextSources> = {}): ContextSources {
  return {
    modelWindow: 128_000,
    bible: items('bible', 4, 5_000), // 20k
    outline: items('outline', 2, 4_000), // 8k
    constraint: { hash: 'cb_1', items: items('constraint', 3, 1_000) }, // 3k
    summaryDetail: items('summary', 5, 3_000), // 15k
    summaryVolume: item('volume', 5_000),
    recall: items('recall', 8, 1_500), // 12k
    reference: items('reference', 12, 800), // 9.6k
    samples: items('sample', 3, 1_500), // 4.5k
    promptCore: items('prompt', 2, 2_000), // 4k
    sourceIds: {
      bible: 'bible-v1',
      outline: 'outline-v1',
      summary: 'summary-v1',
      reference: 'ref-v1',
      prompt: 'prompt-v1',
      sample: 'sample-v1',
    },
    ...overrides,
  };
}

function segment(result: ReturnType<typeof buildContext>, kind: string) {
  return result.manifest.segments.find((candidate) => candidate.kind === kind);
}

describe('① 128k 正常预算', () => {
  it('manifest 总量 ≤80% 窗口，所有来源入 manifest，且不裁剪', () => {
    const result = buildContext(baseSources());
    expect(result.manifest.modelWindow).toBe(128_000);
    expect(result.manifest.usableTokens).toBe(102_400);
    expect(result.manifest.totalTokens).toBeLessThanOrEqual(102_400);
    expect(result.manifest.ratio).toBeLessThanOrEqual(0.8);
    expect(result.manifest.trimmed).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.manifest.trimLog).toEqual([]);

    const kinds = result.manifest.segments.map((candidate) => candidate.kind);
    expect(kinds).toContain('bible');
    expect(kinds).toContain('constraint');
    expect(kinds).toContain('summary');
    expect(kinds).toContain('sample');
    expect(kinds).toContain('output_reserve');
    expect(segment(result, 'bible')?.count).toBe(4);
    expect(segment(result, 'summary')?.count).toBe(6); // 5 细摘要 + 1 卷级
    expect(segment(result, 'output_reserve')?.tokens).toBe(9_216);
  });

  it('parts 不含 output_reserve，内容与 itemIds 对齐', () => {
    const result = buildContext(baseSources());
    expect(result.parts).toHaveLength(8);
    expect(result.parts.some((part) => part.kind === 'output_reserve')).toBe(false);
    const reference = result.parts.find((part) => part.kind === 'reference');
    expect(reference?.itemIds).toHaveLength(12);
    expect(reference?.content.split('\n\n')).toHaveLength(12);
  });

  it('缓存位与来源 id 写进 manifest/budget', () => {
    const result = buildContext(baseSources());
    expect(segment(result, 'bible')?.cacheable).toBe(true);
    expect(segment(result, 'bible')?.sourceId).toBe('bible-v1');
    expect(segment(result, 'prompt')?.cacheable).toBe(true);
    expect(segment(result, 'sample')?.cacheable).toBe(false);
    const bibleLine = result.manifest.budget.lines.find((line) => line.kind === 'bible');
    expect(bibleLine?.targetTokens).toBe(22_528);
    expect(bibleLine?.minTokens).toBe(4_000);
    const outputLine = result.manifest.budget.lines.find((line) => line.kind === 'output_reserve');
    expect(outputLine?.targetTokens).toBe(9_216);
    // 输出预留改由单章字数决定，预算表不再设会抬高低字数章节的下限。
    expect(outputLine?.minTokens).toBe(0);
  });

  it('ContextAssembler class 与纯函数结果一致', () => {
    const sources = baseSources();
    const a = buildContext(sources);
    const b = new ContextAssembler().build(sources);
    expect(b.manifest.totalTokens).toBe(a.manifest.totalTokens);
    expect(b.manifest.segments).toEqual(a.manifest.segments);
  });
});

describe('② 裁剪阶梯与不可裁段', () => {
  function trimSources(): ContextSources {
    return baseSources({
      reference: items('reference', 12, 3_000), // 36k
      samples: items('sample', 3, 3_000), // 9k
      recall: items('recall', 8, 3_000), // 24k
      summaryDetail: items('summary', 5, 6_000), // 30k
      summaryVolume: item('volume', 5_000),
    });
  }

  it('严格顺序：参考书 12→6→3→0、样本 3→2→1→0、召回 8→5（0 下限让整段也能让出）', () => {
    const result = buildContext(trimSources());
    expect(result.manifest.totalTokens).toBeLessThanOrEqual(102_400);
    expect(result.manifest.trimmed).toBe(true);
    expect(result.manifest.trimLog.map((event) => event.kind)).toEqual([
      'reference',
      'reference',
      'reference',
      'sample',
      'sample',
      'sample',
      'recall',
    ]);
    // 参考书与样本整段让出后，摘要这一档这次根本用不上——顺序对了才会这样
    expect(segment(result, 'reference')).toBeUndefined();
    expect(segment(result, 'sample')).toBeUndefined();
    expect(segment(result, 'recall')?.count).toBe(5);
    expect(result.manifest.trimLog.some((event) => event.kind === 'summary')).toBe(false);
  });

  it('圣经/章纲 trimmed=false，约束包也不裁', () => {
    const result = buildContext(trimSources());
    expect(segment(result, 'bible')?.trimmed).toBe(false);
    expect(segment(result, 'outline')?.trimmed).toBe(false);
    expect(segment(result, 'constraint')?.trimmed).toBe(false);
    expect(segment(result, 'prompt')?.trimmed).toBe(false);
    expect(segment(result, 'bible')?.count).toBe(4);
    expect(segment(result, 'outline')?.count).toBe(2);
  });

  it('只裁参考书就能装下时，后续段保持原样', () => {
    const result = buildContext(
      baseSources({
        reference: items('reference', 12, 3_000),
      }),
    );
    expect(result.manifest.trimLog).toHaveLength(1);
    expect(result.manifest.trimLog[0]).toMatchObject({
      kind: 'reference',
      reason: 'ladder',
      fromCount: 12,
      toCount: 6,
    });
    expect(segment(result, 'sample')?.count).toBe(3);
    expect(segment(result, 'recall')?.count).toBe(8);
    expect(segment(result, 'summary')?.count).toBe(6);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.message).toContain('参考书片段 12→6');
  });

  it('来源超过段内上限时记 max-count 裁剪并发 warning', () => {
    const result = buildContext(
      baseSources({
        reference: items('reference', 20, 800),
      }),
    );
    expect(result.manifest.trimLog).toHaveLength(1);
    expect(result.manifest.trimLog[0]).toMatchObject({
      kind: 'reference',
      reason: 'max-count',
      fromCount: 20,
      toCount: 12,
    });
    expect(segment(result, 'reference')?.count).toBe(12);
    expect(segment(result, 'reference')?.trimmed).toBe(true);
    expect(result.warnings.some((warning) => warning.code === 'E_CONTEXT_COMPRESSED')).toBe(true);
    expect(result.warnings.some((warning) => warning.code === 'E_STYLE_SAMPLES_TRIMMED')).toBe(false);
  });
});

describe('③ 超限与 warning 帧', () => {
  function overSources(): ContextSources {
    return baseSources({
      reference: items('reference', 12, 3_000),
      samples: items('sample', 3, 3_000),
      recall: items('recall', 8, 3_000),
      summaryDetail: items('summary', 5, 6_000),
      summaryVolume: item('volume', 5_000),
    });
  }

  it('裁剪后 warning 首条是 E_CONTEXT_COMPRESSED，样本被裁追加 E_STYLE_SAMPLES_TRIMMED', () => {
    const result = buildContext(overSources());
    expect(result.warnings.map((warning) => warning.code)).toEqual([
      'E_CONTEXT_COMPRESSED',
      'E_STYLE_SAMPLES_TRIMMED',
    ]);
    expect(result.warnings[0]?.message).toContain('参考书片段 12→0');
    expect(result.warnings[0]?.message).toContain('L3 样本 3→0');
    expect(result.warnings[0]?.message).toContain('召回片段 8→5');
    expect(result.warnings[0]?.message).not.toContain('前文摘要');
    // 整段被让出时片段不在 segments 里，旧实现会让这条警告静默消失——这里钉住它必须还在
    expect(result.warnings[1]?.message).toContain('3→0');

    const frames = toSseWarningFrames(result.warnings);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({
      event: 'warning',
      data: { code: 'E_CONTEXT_COMPRESSED' },
    });
    expect(JSON.parse(JSON.stringify(frames[1]))).toMatchObject({
      event: 'warning',
      data: { code: 'E_STYLE_SAMPLES_TRIMMED' },
    });
  });

  it('圣经等受保护段本身超预算 → E_CONTEXT_OVERFLOW（413），模型调用计数 0', async () => {
    const fakeProvider = {
      calls: 0,
      async streamChat(): Promise<void> {
        fakeProvider.calls += 1;
      },
    };

    const sources = baseSources({
      bible: items('bible', 25, 5_000), // 125k，单段已超 102.4k
      outline: [],
      constraint: undefined,
      summaryDetail: [],
      summaryVolume: undefined,
      recall: [],
      reference: [],
      samples: [],
      promptCore: [],
    });

    let caught: unknown;
    try {
      buildContext(sources);
      await fakeProvider.streamChat();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ContextAssemblerError);
    const error = caught as ContextAssemblerError;
    expect(error.code).toBe('E_CONTEXT_OVERFLOW');
    expect(error.httpStatus).toBe(413);
    expect(error.detail.requiredTokens).toBeGreaterThan(error.detail.usableTokens);
    expect(fakeProvider.calls).toBe(0);
  });

  it('可选段整段让出后刚好装下：0 下限生效，不再误报 413（413 由受保护段超限那条覆盖）', () => {
    const sources: ContextSources = {
      modelWindow: 128_000,
      bible: items('bible', 12, 5_000), // 60k
      outline: [],
      summaryDetail: items('summary', 5, 1_000),
      summaryVolume: item('volume', 30_000), // 卷级摘要本身很大
      recall: items('recall', 8, 2_000),
      reference: items('reference', 12, 2_000),
      samples: items('sample', 3, 2_000),
      promptCore: [],
    };
    const result = buildContext(sources);
    expect(result.manifest.totalTokens).toBeLessThanOrEqual(result.manifest.usableTokens);
    expect(result.manifest.trimmed).toBe(true);
    // 参考书整段让出：宁可少给参考书，也不裁设定
    expect(segment(result, 'reference')).toBeUndefined();
    expect(segment(result, 'bible')?.trimmed).toBe(false);
  });

  it('memory_degraded=true 且无约束内容 → manifest 无 constraint 段但标记降级', () => {
    const result = buildContext(
      baseSources({
        constraint: { items: [], memoryDegraded: true, memoryModel: 'qwen-long' },
      }),
    );
    expect(result.manifest.memoryDegraded).toBe(true);
    expect(result.manifest.memoryModel).toBe('qwen-long');
    expect(result.manifest.segments.some((candidate) => candidate.kind === 'constraint')).toBe(false);
    const line = result.manifest.budget.lines.find((candidate) => candidate.kind === 'constraint');
    expect(line?.actualTokens).toBe(0);
  });
});

describe('④ token 估算与预算缩放', () => {
  it('estimate = ceil(码点数 × k)；emoji 不按 UTF-16 双长', () => {
    expect(countChars('雨😀')).toBe(2);
    expect(estimateTokens('雨夜')).toBe(4);
    expect(estimateTokens('雨夜', 2.5)).toBe(5);
  });

  it('校准：偏差 ≤10% 保留旧值；>10% 才更新；异常输入保留旧值', () => {
    expect(calibrateTokenRatio(170, 100, 1.7)).toBe(1.7);
    expect(calibrateTokenRatio(100, 100, 1.7)).toBe(1);
    expect(calibrateTokenRatio(300, 100, 1.7)).toBe(3);
    expect(calibrateTokenRatio(0, 100, 1.7)).toBe(1.7);
    expect(calibrateTokenRatio(100, 0, 1.7)).toBe(1.7);
  });

  it('128k 的预算表目标/最小值与架构表一致（缩放到 usable）', () => {
    const lines = scaleBudget(128_000);
    const bible = lines.find((line) => line.spec.kind === 'bible');
    const output = lines.find((line) => line.spec.kind === 'output_reserve');
    expect(bible?.targetTokens).toBe(22_528);
    expect(bible?.minTokens).toBe(4_000);
    expect(output?.targetTokens).toBe(9_216);
    expect(output?.minTokens).toBe(0);
    expect(BUDGET_SPECS.reference.trimCounts).toEqual([12, 6, 3, 0]);
    // 首值 5 = 「重」档上限（PRD 7.4：轻 1–2 / 中 2–3 / 重 3–5）；中档可观测阶梯仍是 3→2→1。
    expect(BUDGET_SPECS.sample.trimCounts).toEqual([5, 3, 2, 1, 0]);
    expect(BUDGET_SPECS.sample.maxCount).toBe(5);
  });

  it('L3 样本段内上限 5 条（重档 3–5 段的载体），超出按 max-count 裁', () => {
    const result = buildContext(baseSources({ samples: items('sample', 8, 500) }));
    expect(segment(result, 'sample')?.count).toBe(5);
    expect(segment(result, 'sample')?.originalCount).toBe(8);
    expect(result.manifest.trimLog.some((t) => t.kind === 'sample' && t.reason === 'max-count')).toBe(true);
  });
});
describe('⑤ 灵感素材段（S3-UI-02 / FR-20）', () => {
  it('素材入 manifest，优先级低于作品档案（bible=1 < material=12）', () => {
    const result = buildContext(baseSources({ material: items('material', 3, 800) }));
    const material = segment(result, 'material');
    expect(material?.count).toBe(3);
    expect(material?.trimmed).toBe(false);
    expect(BUDGET_SPECS.bible.priority).toBeLessThan(BUDGET_SPECS.material.priority);
    // parts 顺序按优先级：素材排在参考书/样本之后，绝不排在圣经之前。
    const partKinds = result.parts.map((part) => part.kind);
    expect(partKinds.indexOf('material')).toBeGreaterThan(partKinds.indexOf('bible'));
    expect(partKinds[partKinds.length - 1]).toBe('material');
  });

  it('没有素材时 manifest 不出现该段（空段不写，避免 UI 误报「用了素材」）', () => {
    const result = buildContext(baseSources());
    expect(segment(result, 'material')).toBeUndefined();
    expect(result.parts.some((part) => part.kind === 'material')).toBe(false);
  });

  it('超过段内上限 6 条时按 max-count 裁剪', () => {
    const result = buildContext(baseSources({ material: items('material', 10, 500) }));
    expect(segment(result, 'material')?.count).toBe(6);
    expect(result.manifest.trimLog.some((event) => event.kind === 'material' && event.reason === 'max-count')).toBe(true);
  });

  it('预算吃紧时素材是第一个被裁的段（裁剪顺序 = 优先级从低到高）', () => {
    const result = buildContext(baseSources({
      reference: items('reference', 12, 3_000),
      material: items('material', 6, 3_000),
    }));
    expect(result.manifest.trimmed).toBe(true);
    expect(result.manifest.trimLog[0]?.kind).toBe('material');
    // 参考书排在素材之后才被动：作者精选的内容优先让路。
    const firstReferenceTrim = result.manifest.trimLog.findIndex((event) => event.kind === 'reference');
    expect(firstReferenceTrim).toBeGreaterThan(0);
  });
});

/**
 * 清单失真的两处回归钉子（2026-11-04）：
 * 调用方写死 tokens 会让必需段被低估、manifest 少报；输出预留被 minTokens
 * 二次抬高会白压输入且与网关 max_tokens 不同值。两者都不报错、只在结果里显形。
 */
describe('清单口径：显式 tokens 与输出预留', () => {
  const longText = '人物设定与关系展开。'.repeat(200);

  it('显式 tokens 小于正文估算时按估算取，不再让写死常数成为低估后门', () => {
    const result = buildContext(baseSources({
      bible: [{ id: 'bible-long', content: longText, tokens: 80 }],
    }));
    const expected = estimateTokens(longText, result.manifest.calibratedK);
    expect(expected).toBeGreaterThan(80);
    expect(segment(result, 'bible')?.tokens).toBe(expected);
  });

  it('显式 tokens 大于正文估算时仍以显式为准（不破坏调用方主动高估）', () => {
    const result = buildContext(baseSources({
      bible: [{ id: 'bible-short', content: '短', tokens: 3_000 }],
    }));
    expect(segment(result, 'bible')?.tokens).toBe(3_000);
  });

  it('传了按章目标字数算的 outputReserveTokens 就原样使用，不被 minTokens 抬高', () => {
    const reserve = 2_824; // 4000 字 / 1.7 × 1.2（shared-types.estimateOutputTokensForChars）
    const result = buildContext(baseSources({ outputReserveTokens: reserve }));
    expect(result.manifest.reservedOutputTokens).toBe(reserve);
    expect(segment(result, 'output_reserve')?.tokens).toBe(reserve);
    // 未被抬高才有意义：旧实现的 minTokens=5000 会把 2824 抬到 5000，白占 2176 token。
    expect(reserve).toBeLessThan(5_000);
    expect(BUDGET_SPECS.output_reserve.minTokens).toBe(0);
  });

  it('没传 outputReserveTokens 时回落到按窗口比例缩放的目标值（保持旧行为）', () => {
    const result = buildContext(baseSources());
    expect(result.manifest.reservedOutputTokens).toBe(9_216);
  });
});
