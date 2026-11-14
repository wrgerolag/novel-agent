/**
 * 内置模板与仿写强度单测（S1-AI-06）：
 * - L1–L5 模板齐全、可确定性渲染；
 * - L4 任务模板集与 JSON Schema 绑定标记；
 * - 轻/中/重映射样本数与 L5 变体；
 * - 用内置模板装配时稳定前缀不含当前章号。
 */
import { describe, expect, it } from 'vitest';
import { assemblePrompt } from '../assembler/assembler';
import {
  BUILT_IN_L4_TASK_TEMPLATES,
  BUILT_IN_TEMPLATES,
  L1_SYSTEM_TEMPLATE,
  L4_CHAPTER_TEMPLATE,
  L4_OUTLINE_CANDIDATES_TEMPLATE_V1,
  L4_OUTLINE_EXPAND_TEMPLATE_V1,
  L4_OUTLINE_REFINE_TEMPLATE_V1,
  L4_SUGGEST_TEMPLATES,
  L5_NEGATIVE_ITEMS,
  L5_SEED_ITEMS,
  L5_VARIANT_COUNTS,
  negativeListForWorkSetting,
  renderNegativeListByStrength,
  renderNegativeListByWorkSetting,
  renderTemplate,
  resolveStrengthProfile,
  selectSamplesByStrength,
  seedQuotaFor,
  STRENGTH_PROFILES,
  structureInstructionFor,
  styleGuardForWorkSetting,
  TEMPLATE_REGISTRY,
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

  it('L4 任务模板集与注册表对齐，记忆/巡检/导入体检绑定 JSON Schema', () => {
    // P2-3：不再写死「17 类」——种类数由注册表与内置表共同决定，
    // 新增/删除一类时这里不该再手改一个数字（历史上有过 15/16/17 三次漂移）。
    const taskKeys = Object.keys(BUILT_IN_L4_TASK_TEMPLATES);
    expect(taskKeys.length).toBeGreaterThanOrEqual(17);
    for (const key of taskKeys) {
      const entry = BUILT_IN_L4_TASK_TEMPLATES[key as keyof typeof BUILT_IN_L4_TASK_TEMPLATES];
      expect(entry.versionId.startsWith('builtin-l4-'), key).toBe(true);
      expect(entry.content.length, key).toBeGreaterThan(20);
      expect(entry.cacheable, key).toBe(false);
    }
    // 注册表里 role='task' 且已入库的 key 必须能在内置表里找到同名 taskKind
    // （局部建议三条在独立的 L4_SUGGEST_TEMPLATES 里；source:'code' 的 6 条按设计与本表无关）
    const builtinKeys = new Set([
      ...taskKeys,
      ...Object.keys(L4_SUGGEST_TEMPLATES).map((mode) =>
        L4_SUGGEST_TEMPLATES[mode as keyof typeof L4_SUGGEST_TEMPLATES].key.replace(/^L4\./u, ''),
      ),
    ]);
    for (const entry of TEMPLATE_REGISTRY.filter(
      // T.* 是任务提示词（system 文案），不进「七层内置模板集」；其余 db 任务模板才对比
      (item) => item.role === 'task' && item.source === 'db' && !item.key.startsWith('T.'),
    )) {
      const short = entry.key.replace(/^L4\./u, '').replace(/^T\./u, '');
      expect(builtinKeys, `注册表任务 key 未落到内置表：${entry.key}`).toContain(short);
    }
    // D9/C1：文风修订与节拍精修进模板集（此前散在 revise.ts 与 runtime 的字符串里，
    // 改了没版本、回滚不了，也无法在提示词管理页看到）
    expect(BUILT_IN_L4_TASK_TEMPLATES.style_revision.versionId).toBe('builtin-l4-style-revision-v1');
    expect(BUILT_IN_L4_TASK_TEMPLATES.chapter_beat.versionId).toBe('builtin-l4-chapter-beat-v1');
    expect(BUILT_IN_L4_TASK_TEMPLATES.style_revision.jsonSchemaBound).toBe(false);
    expect(BUILT_IN_L4_TASK_TEMPLATES.chapter_beat.jsonSchemaBound).toBe(false);
    expect(BUILT_IN_L4_TASK_TEMPLATES.chapter_draft.jsonSchemaBound).toBe(false);
    expect(BUILT_IN_L4_TASK_TEMPLATES.outline_candidates.jsonSchemaBound).toBe(false);
    expect(BUILT_IN_L4_TASK_TEMPLATES.outline_refine.jsonSchemaBound).toBe(false);
    expect(BUILT_IN_L4_TASK_TEMPLATES.outline_expand.jsonSchemaBound).toBe(false);
    // 续写三条与仿写一条：输出形状由各自的解析器收敛，不绑 schema（记忆/巡检那三条才绑）
    for (const key of ['sequel_summary', 'sequel_threads', 'sequel_recap', 'fusion_plan'] as const) {
      expect(BUILT_IN_L4_TASK_TEMPLATES[key].jsonSchemaBound, `${key} 不绑 Schema`).toBe(false);
      expect(Object.keys(BUILT_IN_L4_TASK_TEMPLATES[key]).sort()).toEqual(
        ['cacheable', 'content', 'jsonSchemaBound', 'taskKind', 'versionId'].sort(),
      );
    }
    expect(BUILT_IN_L4_TASK_TEMPLATES.sequel_threads.content).toContain('threads');
    expect(BUILT_IN_L4_TASK_TEMPLATES.fusion_plan.content).toContain('roles');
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

  it('大纲修订模板渲染出当前大纲、建议、模式与参考书', () => {
    const content = renderTemplate(L4_OUTLINE_REFINE_TEMPLATE_V1, {
      workTitle: '记忆档案馆',
      level: 'L0',
      mode: '按建议修改',
      modeDirective: '只改建议涉及的部分',
      feedback: '主题改得更冷峻',
      currentOutline: '{"payload":{"theme":"记忆"}}',
      referenceDigest: '参考书甲：档案员视角',
      referenceExcerpts: '片段一',
      parentOutline: '（无）',
    });
    expect(content).toContain('记忆档案馆');
    expect(content).toContain('按建议修改');
    expect(content).toContain('主题改得更冷峻');
    expect(content).toContain('参考书甲');
    expect(content).toContain('当前大纲');
  });

  it('大纲展开模板渲染出上级大纲、目标层级与补充建议', () => {
    const content = renderTemplate(L4_OUTLINE_EXPAND_TEMPLATE_V1, {
      workTitle: '记忆档案馆',
      sourceLevel: 'L0',
      targetLevel: 'L1',
      feedback: '先交代档案馆规则',
      sourceOutline: '{"payload":{"theme":"记忆"}}',
      referenceDigest: '参考书甲：档案员视角',
      referenceExcerpts: '片段一',
      chapterCount: 24,
    });
    expect(content).toContain('记忆档案馆');
    expect(content).toContain('L0');
    expect(content).toContain('L1');
    expect(content).toContain('先交代档案馆规则');
    expect(content).toContain('参考书甲');
    expect(content).toContain('24 章');
  });

  it('大纲候选模板渲染出提示词、参考书、上级大纲与候选策略', () => {
    const content = renderTemplate(L4_OUTLINE_CANDIDATES_TEMPLATE_V1, {
      workTitle: '记忆档案馆',
      level: 'L0',
      candidateNo: 2,
      candidateCount: 3,
      angle: '冲突前置',
      angleDirective: '尽早引爆核心冲突',
      userBrief: '写一个档案员追查记忆的故事',
      referenceDigest: '参考书甲：档案员视角',
      referenceExcerpts: '片段一',
      parentOutline: '（无）',
      chapterCount: 0,
    });
    expect(content).toContain('记忆档案馆');
    expect(content).toContain('冲突前置');
    expect(content).toContain('写一个档案员追查记忆的故事');
    expect(content).toContain('参考书甲');
    expect(content).toContain('L0');
    expect(content.length).toBeLessThan(2_000);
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

  it('L5 变体条数 8/15/25，清单按强度截断；正向配额全档渲染', () => {
    expect(L5_VARIANT_COUNTS).toEqual({ basic: 8, standard: 15, strong: 25 });
    expect(L5_NEGATIVE_ITEMS).toHaveLength(25);
    for (const strength of ['light', 'mid', 'heavy'] as const) {
      const content = renderNegativeListByStrength(strength);
      const [negativeBlock, rest] = content.split('本章配额（正向）：');
      const negativeLines = (negativeBlock ?? '').split('\n').filter((line) => /^\d+\./u.test(line));
      expect(negativeLines).toHaveLength(
        L5_VARIANT_COUNTS[STRENGTH_PROFILES[strength].negativeListVariant],
      );
      const seedLines = (rest ?? '').split('\n').filter((line) => line.startsWith('- '));
      expect(seedLines).toHaveLength(L5_SEED_ITEMS.length);
      // P1-2：禁令要配「改前/改后」的落点，否则模型只知道避开什么
      expect(content).toContain('对照写法（只学怎么落笔，一字不许照抄这些句子）：');
      expect(content).toContain('改前：');
      expect(content).toContain('改后：');
    }
    expect(renderNegativeListByStrength('mid')).toContain('避免用抽象情绪词代替具体感受');
    // 清单只收文学表达项：不出现任何拦截词表类措辞（本项目不做内容审核与词表拦截）
    const BLOCKLIST_WORDS = ['敏感', '审核', '合规', '违禁', '政治', '过滤'];
    for (const item of L5_NEGATIVE_ITEMS) {
      for (const word of BLOCKLIST_WORDS) {
        expect(item, `L5 清单不应出现「${word}」`).not.toContain(word);
      }
    }
    for (const item of L5_SEED_ITEMS) {
      for (const word of BLOCKLIST_WORDS) {
        expect(item, `L5 配额不应出现「${word}」`).not.toContain(word);
      }
    }
  });

  it('P0-5 分级词表：zero/density 与渲染同源，告知条数 = 检测可见条数', () => {
    for (const raw of ['light', 'medium', 'heavy'] as const) {
      const guard = styleGuardForWorkSetting(raw);
      expect(guard.zero.length).toBeGreaterThan(0);
      // density 条目全部落在第 21–25 条（2026-11-08 追加段），所以只有 strong 档
      // 既渲染也检测密度词；basic/standard 未告知，就不检测。
      expect(guard.density.length > 0).toBe(guard.variant === 'strong');
      for (const item of guard.density) {
        expect(item.perKiloCap).toBeGreaterThan(0);
        expect(typeof item.phrase).toBe('string');
      }
      // 同一短语不会同时出现在 zero 与 density（旧 15 条的“不禁/不由得”已归 density）
      for (const phrase of guard.zero) {
        expect(
          guard.density.some((item) => item.phrase === phrase),
          `「${phrase}」不应同时出现在 zero 与 density`,
        ).toBe(false);
      }
    }
    // P0-5：恒用全量会让 light 档被告知 8 条、却按 25 条扣分（「未告知规则」告警）。
    const light = styleGuardForWorkSetting('light');
    const medium = styleGuardForWorkSetting('medium');
    const heavy = styleGuardForWorkSetting('heavy');
    expect([light.ruleCount, medium.ruleCount, heavy.ruleCount]).toEqual([8, 15, 25]);
    expect([light.variant, medium.variant, heavy.variant]).toEqual(['basic', 'standard', 'strong']);
    for (const raw of ['light', 'medium', 'heavy'] as const) {
      const guard = styleGuardForWorkSetting(raw);
      // 渲染档位、检测档位、设置页展示的条数三者同源
      expect(guard.ruleCount).toBe(negativeListForWorkSetting(raw).itemCount);
      expect(renderNegativeListByWorkSetting(raw)).toContain(`${String(guard.ruleCount)}. `);
      // 告警能指回被明确告知的规则编号
      for (const phrase of guard.zero) {
        const ruleNo = guard.phraseRuleNos[phrase];
        expect(ruleNo, `「${phrase}」应有规则编号`).toBeGreaterThan(0);
        expect(ruleNo).toBeLessThanOrEqual(guard.ruleCount);
      }
    }
    // 高档是低档的超集，低档不再出现「从未告知」的短语
    for (const phrase of light.zero) expect(heavy.zero).toContain(phrase);
    expect(light.zero.length + light.density.length).toBeLessThan(
      heavy.zero.length + heavy.density.length,
    );
  });

  it('P1-1 覆盖：卡摘掉的 L5 条既不渲染也不检测（渲染与检测同源）', () => {
    const excluded = ['density_sudden'];
    const rendered = renderNegativeListByWorkSetting('heavy', { excludeRuleIds: excluded });
    expect(rendered).not.toContain('转折靠事件本身，不靠副词报幕');
    const guard = styleGuardForWorkSetting('heavy', excluded);
    expect([...guard.zero, ...guard.density.map((item) => item.phrase)]).not.toContain('突然');
    expect(guard.ruleCount).toBe(negativeListForWorkSetting('heavy', excluded).itemCount);
    expect(guard.ruleCount).toBe(L5_VARIANT_COUNTS.strong - 1);
    // 未被摘掉的档位照旧（摘除只作用于传了 id 的调用）
    expect(negativeListForWorkSetting('heavy').itemCount).toBe(L5_VARIANT_COUNTS.strong);
  });

  it('P1-2 配额随目标字数折算，不写死「三处」', () => {
    expect(seedQuotaFor(4000)).toEqual({ sense: 3, aside: 2, freshEvery: 500 });
    expect(seedQuotaFor(1200).sense).toBe(3);
    expect(seedQuotaFor(12000).sense).toBeGreaterThan(3);
    expect(seedQuotaFor(12000).aside).toBeGreaterThan(2);
    // 非法输入不炸，回落到基准档
    expect(seedQuotaFor(Number.NaN)).toEqual(seedQuotaFor(4000));
    const long = renderNegativeListByWorkSetting('mid', { wordTarget: 12000 });
    expect(long).toContain(`至少 ${String(seedQuotaFor(12000).sense)} 处`);
    expect(long).toContain(`全章放 ${String(12000 / 500)} 处`);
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

  // S-06：样本层 L3 已退出默认装配（样本走上下文 sample 段），这里只装 L1/L2/L5/L4
  function builtInLayers(): Record<'L1' | 'L2' | 'L5' | 'L4', { versionId: string; content: string }> {
    return {
      L1: {
        versionId: BUILT_IN_TEMPLATES.L1.versionId,
        content: renderTemplate(BUILT_IN_TEMPLATES.L1.content, styleVars),
      },
      L2: {
        versionId: BUILT_IN_TEMPLATES.L2.versionId,
        content: renderTemplate(BUILT_IN_TEMPLATES.L2.content, styleVars),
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
    expect(bundle.segments.map((segment) => segment.key)).toEqual(['L1', 'L2', 'L5', 'L4']);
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
      // 只看负面清单段：正向配额与「改前/改后」对照也带编号，不能混进来
      const negativeBlock = renderNegativeListByWorkSetting(raw).split('本章配额（正向）：')[0] ?? '';
      const rendered = negativeBlock.split('\n').filter((line) => /^\d+\./u.test(line));
      expect(rendered).toHaveLength(negativeListForWorkSetting(raw).itemCount);
    }
  });
});

describe('批次 3：L4 章纲 / 续写 v2', () => {
  it('章纲 v2 含 function 字段且可确定性渲染，渲染后不残留占位符', () => {
    const template = BUILT_IN_L4_TASK_TEMPLATES.outline.content;
    expect(template).toContain('function');
    expect(template).toContain('本章对主线的实际作用');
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
});
