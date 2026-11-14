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
import {
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  L4_CONTINUATION_TEMPLATE_V2,
  L4_OUTLINE_TEMPLATE_V2,
  L5_ANCHOR_PAIRS,
  renderNegativeListByStrength,
} from './index';

/** 批次 3 之前线上在用的 v1 原文（历史基线，勿改）。 */
const OUTLINE_V1 = `任务：为第{{chapterNo}}章生成章纲。
六字段：章号、核心事件、出场人物、信息增量、章末悬念、目标字数。
上一章末尾：{{previousHook}}
只输出章纲条目，不写正文。`;

const CONTINUATION_V1 = `任务：从以下片段之后续写 {{wordTarget}} 字，保持人物、时间线与文风一致，不重述前文。
片段：{{tail}}`;

/**
 * 单条模板相对 v1 的字符增量上限。实测值：章纲 +357（批次 3）→ +451（0039 补
 * 「一律简体中文」+「单章 4000 字」两条口径）→ +475（0040 去套路化：hook 放宽为
 * 多种收尾、function 去五档节拍器，净 +24）→ +546（0041 补 L0 字段形状：
 * mainCharacters 固定 name/role/description 数组、lengthTarget 明确全书字数，
 * 修的是「三份候选三种人物形态、界面出现 [object Object]」的真实缺陷）；
 * 续写 +96 → +122（0040 补「冲突升级要有因果，不硬补动作」）。
 * 上限留了约 10–50% 余量，再往里塞规则就该拆新层而不是继续加长。
 * 抬上限必须带实测数字与理由：语言口径修的是「生成整份英文大纲」的真实缺陷，
 * 字数口径修的是「模型自填 250 字」的真实缺陷；0040 修的是「每章结尾必是疑问/
 * 威胁、功能字段被当节拍器循环」的真实缺陷（作者授权的口径变更）；0041 修的是
 * L0 结构化字段没有形状约定、模型每次给不同结构（界面无法渲染）的缺陷，均不可省。
 */
const OUTLINE_MAX_GROWTH_CHARS = 600;
const CONTINUATION_MAX_GROWTH_CHARS = 160;
/** token 估算（estimatePromptTokens 按 1.7 字符/元估）：章纲 +607 → +767 → +808（0040）→ +928（0041）。 */
const MAX_GROWTH_TOKENS = 1_000;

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

describe('P1-6 全量模板长度门禁（任一 key 超阈值即红）', () => {
  /**
   * 每层字符上限。取值口径不是「凑整数」，而是「这一层再长就该拆层」：
   * - L1/L2 是稳定前缀，每加 100 字，全书每一章都多付一次（缓存命中也要传输）；
   * - L4 任务模板可以长（要写清 JSON 契约），但超过 4000 字说明它在写教程；
   * - L5 含负面清单 25 条 + 正向配额 + 正例锚，3500 是当前实测的 1.4 倍。
   */
  const LAYER_CHAR_CAPS: Readonly<Record<string, number>> = {
    L1: 800,
    L2: 800,
    L3: 300,
    L4: 4_000,
    L5: 3_500,
  };

  it('内置 L1–L5 模板都在上限内', () => {
    for (const [layer, template] of Object.entries(BUILT_IN_TEMPLATES)) {
      const cap = LAYER_CHAR_CAPS[layer] ?? 4_000;
      expect(template.content.length, `${layer} 模板 ${String(template.content.length)} 字 > ${String(cap)}`).toBeLessThanOrEqual(cap);
    }
  });

  it('全部 L4 任务模板都在上限内（含大纲族与硬编码角色提示词）', () => {
    for (const [kind, template] of Object.entries(BUILT_IN_L4_TASK_TEMPLATES)) {
      expect(
        template.content.length,
        `${kind} 模板 ${String(template.content.length)} 字 > ${String(LAYER_CHAR_CAPS['L4'])}`,
      ).toBeLessThanOrEqual(LAYER_CHAR_CAPS['L4'] ?? 4_000);
    }
  });

  it('L5 三档渲染结果与正例锚都在上限内', () => {
    for (const strength of ['light', 'mid', 'heavy'] as const) {
      const rendered = renderNegativeListByStrength(strength);
      expect(rendered.length, `L5/${strength}`).toBeLessThanOrEqual(LAYER_CHAR_CAPS['L5'] ?? 3_500);
    }
    for (const pair of L5_ANCHOR_PAIRS) {
      expect(pair.before.length, '正例锚「改前」超过 80 字会变成新模板腔').toBeLessThanOrEqual(80);
      expect(pair.after.length, '正例锚「改后」超过 80 字会变成新模板腔').toBeLessThanOrEqual(80);
    }
  });
});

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

  it('单条模板的 token 增量不超过上限（章纲 +928、续写 +207 为当前实测）', () => {
    const outlineDelta = estimatePromptTokens(L4_OUTLINE_TEMPLATE_V2) - estimatePromptTokens(OUTLINE_V1);
    const continuationDelta =
      estimatePromptTokens(L4_CONTINUATION_TEMPLATE_V2) - estimatePromptTokens(CONTINUATION_V1);
    expect(outlineDelta).toBeGreaterThan(0);
    expect(outlineDelta).toBeLessThanOrEqual(MAX_GROWTH_TOKENS);
    expect(continuationDelta).toBeGreaterThan(0);
    expect(continuationDelta).toBeLessThanOrEqual(MAX_GROWTH_TOKENS);
  });
});
