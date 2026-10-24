/**
 * 内置模板与仿写强度单测（S1-AI-06）：
 * - L1–L5 模板齐全、无审核指令、可确定性渲染；
 * - L4 任务模板集与 JSON Schema 绑定标记；
 * - 轻/中/重映射样本数与 L5 变体；
 * - 用内置模板装配时稳定前缀不含当前章号。
 */
import { describe, expect, it } from 'vitest';
import type { PromptSegmentKey } from '../layers';
import { checkPurity } from '../purity/guard';
import { assemblePrompt } from '../assembler/assembler';
import {
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  L1_SYSTEM_TEMPLATE,
  L4_CHAPTER_TEMPLATE,
  L5_NEGATIVE_ITEMS,
  L5_VARIANT_COUNTS,
  negativeListForWorkSetting,
  renderNegativeListByStrength,
  renderNegativeListByWorkSetting,
  renderTemplate,
  resolveStrengthProfile,
  selectSamplesByStrength,
  STRENGTH_PROFILES,
  structureInstructionFor,
  TemplateRenderError,
} from './index';

describe('L1–L5 内置模板', () => {
  it('五个层齐全，稳定层 cacheable=true、动态层 false', () => {
    expect(Object.keys(BUILT_IN_TEMPLATES).sort()).toEqual(['L1', 'L2', 'L3', 'L4', 'L5']);
    expect(BUILT_IN_TEMPLATES.L1.cacheable).toBe(true);
    expect(BUILT_IN_TEMPLATES.L2.cacheable).toBe(true);
    expect(BUILT_IN_TEMPLATES.L5.cacheable).toBe(true);
    expect(BUILT_IN_TEMPLATES.L3.cacheable).toBe(false);
    expect(BUILT_IN_TEMPLATES.L4.cacheable).toBe(false);
  });

  it('内置模板全部通过纯净检查', () => {
    for (const [layer, template] of Object.entries(BUILT_IN_TEMPLATES)) {
      const result = checkPurity(template.content, layer as PromptSegmentKey);
      expect(result.ok, `${layer}：${result.violations.map((item) => item.excerpt).join(' | ')}`).toBe(
        true,
      );
    }
  });

  it('L4 任务模板集含 8 类，记忆/巡检/导入体检绑定 JSON Schema', () => {
    expect(Object.keys(BUILT_IN_L4_TASK_TEMPLATES)).toHaveLength(8);
    expect(BUILT_IN_L4_TASK_TEMPLATES.chapter_draft.jsonSchemaBound).toBe(false);
    expect(BUILT_IN_L4_TASK_TEMPLATES.memory_extract.jsonSchemaBound).toBe(true);
    expect(BUILT_IN_L4_TASK_TEMPLATES.fullbook_audit.jsonSchemaBound).toBe(true);
    expect(BUILT_IN_L4_TASK_TEMPLATES.import_check.jsonSchemaBound).toBe(true);
  });
});

describe('模板渲染', () => {
  it('L1 渲染出题材/视角；缺变量抛 TemplateRenderError', () => {
    const content = renderTemplate(L1_SYSTEM_TEMPLATE, { genre: '悬疑', pov: '第三人称' });
    expect(content).toContain('悬疑');
    expect(content).toContain('第三人称');
    expect(() => renderTemplate(L1_SYSTEM_TEMPLATE, { genre: '悬疑' })).toThrowError(
      TemplateRenderError,
    );
    expect(
      renderTemplate('开头 {{missing}} 结尾', {}, { strict: false }),
    ).toBe('开头 {{missing}} 结尾');
  });

  it('L4 章节模板渲染出章号、字数与结构提示', () => {
    const content = renderTemplate(L4_CHAPTER_TEMPLATE, {
      chapterTitle: '雨夜',
      chapterNo: 3,
      wordTarget: 3000,
      coreEvent: '沈砚在桥下等人',
      characters: '沈砚、老周',
      infoGain: '旧信出现',
      hook: '桥下多了一双鞋',
      structureInstruction: structureInstructionFor('mid'),
    });
    expect(content).toContain('第3章');
    expect(content).toContain('3000');
    expect(content).toContain('沈砚在桥下等人');
    expect(content).toContain('结构');
  });
});

describe('仿写强度映射', () => {
  it('light/mid/heavy 的样本数、结构参考与清单变体', () => {
    expect(STRENGTH_PROFILES.light).toMatchObject({
      sampleLimit: 2,
      includeStructure: false,
      negativeListVariant: 'basic',
    });
    expect(STRENGTH_PROFILES.mid).toMatchObject({
      sampleLimit: 3,
      includeStructure: true,
      negativeListVariant: 'standard',
    });
    expect(STRENGTH_PROFILES.heavy).toMatchObject({
      sampleLimit: 5,
      includeStructure: true,
      negativeListVariant: 'strong',
    });
    expect(selectSamplesByStrength([1, 2, 3, 4, 5], 'light')).toEqual([1, 2]);
    expect(selectSamplesByStrength([1, 2, 3, 4, 5], 'mid')).toEqual([1, 2, 3]);
    expect(selectSamplesByStrength([1, 2, 3, 4, 5], 'heavy')).toEqual([1, 2, 3, 4, 5]);
    expect(resolveStrengthProfile('mid').sampleLimit).toBe(3);
    expect(() => resolveStrengthProfile('extreme')).toThrowError(/未知仿写强度/);
  });

  it('L5 变体条数 8/12/15，清单含「敏感」但不触发纯净拦截', () => {
    expect(L5_VARIANT_COUNTS).toEqual({ basic: 8, standard: 12, strong: 15 });
    expect(L5_NEGATIVE_ITEMS).toHaveLength(15);
    for (const strength of ['light', 'mid', 'heavy'] as const) {
      const content = renderNegativeListByStrength(strength);
      const lines = content.split('\n');
      expect(lines).toHaveLength(1 + L5_VARIANT_COUNTS[STRENGTH_PROFILES[strength].negativeListVariant]);
      expect(checkPurity(content, 'L5').ok).toBe(true);
    }
    expect(renderNegativeListByStrength('mid')).toContain('敏感');
    expect(renderNegativeListByStrength('light')).not.toContain('敏感');
  });
});

describe('内置模板装配', () => {
  const styleVars = {
    genre: '悬疑',
    pov: '第三人称',
    avgSentenceLen: 18,
    sentenceCv: 0.21,
    dialogueRatio: 0.4,
    metaphorDensity: 0.1,
    idiomDensity: 0.05,
    paragraphRhythm: '短段为主',
    samples: '雨落在瓦上，他把信收进袖中。',
    chapterTitle: '雨夜',
    chapterNo: 3,
    wordTarget: 3000,
    coreEvent: '沈砚在桥下等人',
    characters: '沈砚、老周',
    infoGain: '旧信出现',
    hook: '桥下多了一双鞋',
    structureInstruction: structureInstructionFor('mid'),
  };

  function builtInLayers(): Record<'L1' | 'L2' | 'L3' | 'L4' | 'L5', { versionId: string; content: string }> {
    return {
      L1: {
        versionId: BUILT_IN_TEMPLATES.L1.versionId,
        content: renderTemplate(BUILT_IN_TEMPLATES.L1.content, styleVars),
      },
      L2: {
        versionId: BUILT_IN_TEMPLATES.L2.versionId,
        content: renderTemplate(BUILT_IN_TEMPLATES.L2.content, styleVars),
      },
      L3: {
        versionId: BUILT_IN_TEMPLATES.L3.versionId,
        content: renderTemplate(BUILT_IN_TEMPLATES.L3.content, styleVars),
      },
      L4: {
        versionId: BUILT_IN_TEMPLATES.L4.versionId,
        content: renderTemplate(BUILT_IN_TEMPLATES.L4.content, styleVars),
      },
      L5: {
        versionId: BUILT_IN_TEMPLATES.L5.versionId,
        content: BUILT_IN_TEMPLATES.L5.content,
      },
    };
  }

  it('稳定前缀不含当前章号；动态 L4 才含章号', () => {
    const bundle = assemblePrompt({ taskKind: 'chapter_draft', layers: builtInLayers(), vars: styleVars });
    expect(bundle.segments.map((segment) => segment.key)).toEqual(['L1', 'L2', 'L5', 'L3', 'L4']);
    const stableText = bundle.segments
      .filter((segment) => segment.stable)
      .map((segment) => bundle.text.slice(segment.textStart, segment.textEnd))
      .join('\n');
    expect(stableText).not.toContain('第3章');
    expect(bundle.text).toContain('第3章');
  });

  it('内置模板装配两次 hash 一致；只改 L4 时 cachePrefixHash 不变', () => {
    const a = assemblePrompt({ taskKind: 'chapter_draft', layers: builtInLayers(), vars: styleVars });
    const b = assemblePrompt({ taskKind: 'chapter_draft', layers: builtInLayers(), vars: styleVars });
    expect(b.bundleHash).toBe(a.bundleHash);
    expect(b.cachePrefixHash).toBe(a.cachePrefixHash);

    const changedLayers = builtInLayers();
    changedLayers.L4 = {
      versionId: BUILT_IN_TEMPLATES.L4.versionId,
      content: renderTemplate(BUILT_IN_TEMPLATES.L4.content, { ...styleVars, chapterNo: 4 }),
    };
    const changed = assemblePrompt({
      taskKind: 'chapter_draft',
      layers: changedLayers,
      vars: styleVars,
    });
    expect(changed.bundleHash).not.toBe(a.bundleHash);
    expect(changed.cachePrefixHash).toBe(a.cachePrefixHash);
  });

  it('所有内置层渲染后仍通过纯净检查', () => {
    const layers = builtInLayers();
    for (const [layer, input] of Object.entries(layers)) {
      expect(checkPurity(input.content, layer as PromptSegmentKey).ok).toBe(true);
    }
  });
});

describe('作品设置仿写强度 → L5 版本（S3-UI-03）', () => {
  it('light/medium/heavy 分别落到 basic/standard/strong 的 8/12/15 条', () => {
    expect(negativeListForWorkSetting('light')).toEqual({ variant: 'basic', itemCount: L5_VARIANT_COUNTS.basic });
    expect(negativeListForWorkSetting('medium')).toEqual({ variant: 'standard', itemCount: L5_VARIANT_COUNTS.standard });
    expect(negativeListForWorkSetting('heavy')).toEqual({ variant: 'strong', itemCount: L5_VARIANT_COUNTS.strong });
    // 本包内部档位名仍是 mid，两种拼写都收。
    expect(negativeListForWorkSetting('mid').variant).toBe('standard');
  });

  it('未知强度直接抛错，不静默按默认档渲染', () => {
    expect(() => negativeListForWorkSetting('ultra')).toThrow(/未知仿写强度/u);
  });

  it('渲染条数与映射条数一致（防两处各写一份数字）', () => {
    for (const raw of ['light', 'medium', 'heavy'] as const) {
      const rendered = renderNegativeListByWorkSetting(raw).split('\n').filter((line) => /^\d+\./u.test(line));
      expect(rendered).toHaveLength(negativeListForWorkSetting(raw).itemCount);
    }
  });
});

describe('批次 3：L4 章纲 / 续写 v2', () => {
  it('章纲 v2 含 function 字段且可确定性渲染，渲染后不残留占位符', () => {
    const template = BUILT_IN_L4_TASK_TEMPLATES.outline.content;
    expect(template).toContain('function');
    expect(template).toContain('本章在结构里的功能');
    expect(BUILT_IN_L4_TASK_TEMPLATES.outline.versionId).toBe('builtin-l4-outline-v2');
    const rendered = renderTemplate(template, {
      workTitle: '灯塔守夜人',
      level: 'L2',
      previousHook: '灯灭了',
    });
    expect(rendered).toContain('灯塔守夜人');
    expect(rendered).not.toContain('{{');
  });

  it('续写 v2 四要素齐全（前情/改变/下一拍/尾巴），不再只喂 tail', () => {
    const template = BUILT_IN_L4_TASK_TEMPLATES.continuation.content;
    for (const token of ['{{summary}}', '{{sceneChange}}', '{{nextBeat}}', '{{tail}}', '{{wordTarget}}']) {
      expect(template).toContain(token);
    }
    expect(BUILT_IN_L4_TASK_TEMPLATES.continuation.versionId).toBe('builtin-l4-continuation-v2');
  });

  it('两个 v2 模板都过纯净闸门（L4 只收文学指令，不含审核类指令）', () => {
    for (const content of [
      BUILT_IN_L4_TASK_TEMPLATES.outline.content,
      BUILT_IN_L4_TASK_TEMPLATES.continuation.content,
    ]) {
      const result = checkPurity(content, 'L4');
      expect(result.ok).toBe(true);
    }
  });
});
