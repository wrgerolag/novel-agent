/**
 * 提示词膨胀与缓存前缀稳定性门禁（批次 3 v2 模板的量化验收）。
 *
 * v2 报告把「提示词膨胀上限」列为风险，但没有落成可执行的 gate；这里补上：
 * 1. 模板变长要有硬上限，超限即红，避免后人在 L4 上无限加规则；
 * 2. L4 属于动态段，改动**不得**影响稳定前缀哈希（否则全书重算缓存，成本翻倍）；
 * 3. 同时记录真实 token 增量，作为预算评估依据。
 *
 * 基线取批次 3 之前的 v1 模板原文（写死在此，作为不可回退的历史参照）。
 */
import { describe, expect, it } from 'vitest';

import { assemblePrompt, estimatePromptTokens } from '../assembler/assembler';
import { BUILT_IN_TEMPLATES, L4_CONTINUATION_TEMPLATE_V2, L4_OUTLINE_TEMPLATE_V2 } from './index';

/** 批次 3 之前线上在用的 v1 原文（历史基线，勿改）。 */
const OUTLINE_V1 = `任务：为第{{chapterNo}}章生成章纲。
六字段：章号、核心事件、出场人物、信息增量、章末悬念、目标字数。
上一章末尾：{{previousHook}}
只输出章纲条目，不写正文。`;

const CONTINUATION_V1 = `任务：从以下片段之后续写 {{wordTarget}} 字，保持人物、时间线与文风一致，不重述前文。
片段：{{tail}}`;

/**
 * 单条模板相对 v1 的字符增量上限。实测值：章纲 +357、续写 +96；
 * 上限留了约 10–50% 余量，再往里塞规则就该拆新层而不是继续加长。
 */
const OUTLINE_MAX_GROWTH_CHARS = 420;
const CONTINUATION_MAX_GROWTH_CHARS = 160;
/** token 估算（estimatePromptTokens 按 1.7 字符/元估）：章纲实测 +607、续写实测 +163。 */
const MAX_GROWTH_TOKENS = 700;

function chapterBundle(l4Content: string, versionId: string) {
  return assemblePrompt({
    taskKind: 'chapter_draft',
    layers: {
      L1: { versionId: 'builtin-l1-v1', content: BUILT_IN_TEMPLATES.L1.content },
      L2: { versionId: 'builtin-l2-v1', content: BUILT_IN_TEMPLATES.L2.content },
      L5: { versionId: 'builtin-l5-v1', content: BUILT_IN_TEMPLATES.L5.content },
      L4: { versionId, content: l4Content },
    },
    vars: { chapterNo: 1, wordTarget: 3000 },
    budget: { window: 128_000, reservedTokens: 10_000 },
  });
}

describe('批次 3 模板膨胀门禁', () => {
  it('章纲 v2 相对 v1 的字符增量在上限内', () => {
    const growth = L4_OUTLINE_TEMPLATE_V2.length - OUTLINE_V1.length;
    expect(growth).toBeGreaterThan(0);
    expect(growth).toBeLessThanOrEqual(OUTLINE_MAX_GROWTH_CHARS);
  });

  it('续写 v2 相对 v1 的字符增量在上限内', () => {
    const growth = L4_CONTINUATION_TEMPLATE_V2.length - CONTINUATION_V1.length;
    expect(growth).toBeGreaterThan(0);
    expect(growth).toBeLessThanOrEqual(CONTINUATION_MAX_GROWTH_CHARS);
  });

  it('L4 换版不动稳定前缀哈希，只改 bundle 哈希（缓存不因任务模板失效）', () => {
    const before = chapterBundle(OUTLINE_V1, 'builtin-l4-outline-v1');
    const after = chapterBundle(L4_OUTLINE_TEMPLATE_V2, 'builtin-l4-outline-v2');
    expect(after.cachePrefixHash).toBe(before.cachePrefixHash);
    expect(after.bundleHash).not.toBe(before.bundleHash);
  });

  it('单条模板的 token 增量不超过上限（章纲 +607、续写 +163 为当前实测）', () => {
    const outlineDelta = estimatePromptTokens(L4_OUTLINE_TEMPLATE_V2) - estimatePromptTokens(OUTLINE_V1);
    const continuationDelta =
      estimatePromptTokens(L4_CONTINUATION_TEMPLATE_V2) - estimatePromptTokens(CONTINUATION_V1);
    expect(outlineDelta).toBeGreaterThan(0);
    expect(outlineDelta).toBeLessThanOrEqual(MAX_GROWTH_TOKENS);
    expect(continuationDelta).toBeGreaterThan(0);
    expect(continuationDelta).toBeLessThanOrEqual(MAX_GROWTH_TOKENS);
  });
});
