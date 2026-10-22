/**
 * 约束包契约测试（S2-AI-06 / S2-QA-07 ①）：
 * 正例 1 + 负例 6（缺 evidence / 超 3K / 未来剧情 / chapterNo 不符 / schemaVersion 错 / 未知字段）
 * + 裁剪（mustNot 永不裁）。
 */
import { describe, expect, it } from 'vitest';

import {
  CONSTRAINT_BUNDLE_VERSION,
  ConstraintBundleError,
  canonicalJson,
  constraintBundleHash,
  constraintBundleSections,
  constraintBundleTokens,
  parseConstraintBundle,
  parseConstraintBundleText,
  renderConstraintBundle,
} from './constraint-bundle';

function bundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: CONSTRAINT_BUNDLE_VERSION,
    chapterNo: 10,
    mustKeep: [
      {
        kind: 'character',
        subject: '林晚',
        fact: '她左手有旧伤，不能提重物。',
        evidence: { chapterNo: 3, quote: '左手那道疤又开始疼。' },
      },
    ],
    mustNot: [
      {
        kind: 'early_payoff',
        subject: '匿名档案',
        rule: '不得在本章揭晓寄件人身份。',
        evidence: { chapterNo: 8, quote: '寄件人一栏是空的。' },
      },
    ],
    timeline: [{ chapterNo: 9, event: '雨夜收到第二封信', evidence: { chapterNo: 9, quote: '第二封信到了。' } }],
    openForeshadows: [
      {
        label: '档案馆的租金',
        setChapterNo: 2,
        plannedPayoffChapterNo: 18,
        evidence: { chapterNo: 2, quote: '房东又催租了。' },
      },
    ],
    recentEvents: [{ chapterNo: 9, summary: '林晚发现档案缺页', evidence: { chapterNo: 9, quote: '缺了三页。' } }],
    voice: { pov: '第三人称限知', tone: '克制' },
    confidence: 0.82,
    warnings: [],
    ...overrides,
  };
}

describe('parseConstraintBundle', () => {
  it('正例：接受并给出稳定 hash / token 估算', () => {
    const parsed = parseConstraintBundle(bundle(), { chapterNo: 10 });
    expect(parsed.bundle.chapterNo).toBe(10);
    expect(parsed.tokens).toBeLessThanOrEqual(3_000);
    expect(parsed.trimmed).toBe(false);
    expect(parsed.hash).toBe(constraintBundleHash(parsed.bundle));
    // 同一内容不同键序 → 同一 hash（canonicalJson）
    expect(constraintBundleHash(parseConstraintBundle(bundle()).bundle)).toBe(parsed.hash);
  });

  it('负例 1：缺 evidence → E_CONSTRAINT_INVALID', () => {
    const bad = bundle({
      mustKeep: [{ kind: 'character', subject: '林晚', fact: '旧伤' }],
    });
    expect(() => parseConstraintBundle(bad)).toThrow(ConstraintBundleError);
    try {
      parseConstraintBundle(bad);
    } catch (error) {
      expect((error as ConstraintBundleError).code).toBe('E_CONSTRAINT_INVALID');
      expect((error as ConstraintBundleError).issues.join(' ')).toContain('evidence');
    }
  });

  it('负例 2：mustNot 过大无法裁剪 → E_CONSTRAINT_OVERSIZE', () => {
    const huge = bundle({
      mustNot: Array.from({ length: 30 }, (_, index) => ({
        kind: 'contradiction',
        subject: `约束${String(index)}`,
        rule: '不得提前揭晓。'.repeat(20),
        evidence: { chapterNo: 9, quote: '原文'.repeat(50) },
      })),
    });
    try {
      parseConstraintBundle(huge);
      throw new Error('应当抛出');
    } catch (error) {
      expect((error as ConstraintBundleError).code).toBe('E_CONSTRAINT_OVERSIZE');
    }
  });

  it('负例 3：出现当前章之后的剧情 → 拒绝', () => {
    const future = bundle({
      recentEvents: [{ chapterNo: 12, summary: '未来的事', evidence: { chapterNo: 12, quote: '未来' } }],
    });
    expect(() => parseConstraintBundle(future, { chapterNo: 10 })).toThrow(/当前章之后/);
  });

  it('负例 4：chapterNo 与当前章不符 → 拒绝', () => {
    expect(() => parseConstraintBundle(bundle(), { chapterNo: 11 })).toThrow(/≠ 当前章/);
  });

  it('负例 5：schemaVersion 错 → 拒绝', () => {
    expect(() => parseConstraintBundle(bundle({ schemaVersion: 2 }))).toThrow(ConstraintBundleError);
  });

  it('负例 6：未知字段 → 严格模式拒绝', () => {
    expect(() => parseConstraintBundle(bundle({ extra: true }))).toThrow(ConstraintBundleError);
  });

  it('裁剪：mustKeep 从尾部压缩，mustNot 永不裁', () => {
    const many = bundle({
      mustKeep: Array.from({ length: 40 }, (_, index) => ({
        kind: 'world',
        subject: `规则${String(index)}`,
        fact: '设定说明'.repeat(30),
        evidence: { chapterNo: 5, quote: '依据'.repeat(30) },
      })),
    });
    const parsed = parseConstraintBundle(many);
    expect(parsed.trimmed).toBe(true);
    expect(parsed.tokens).toBeLessThanOrEqual(3_000);
    expect(parsed.bundle.mustNot).toHaveLength(1);
    expect(parsed.bundle.mustKeep.length).toBeLessThan(40);
  });
});

describe('parseConstraintBundleText / render', () => {
  it('容忍 markdown 围栏与前后解释文字', () => {
    const text = `好的，约束包如下：\n\`\`\`json\n${JSON.stringify(bundle())}\n\`\`\`\n以上。`;
    const parsed = parseConstraintBundleText(text, { chapterNo: 10 });
    expect(parsed.bundle.chapterNo).toBe(10);
  });

  it('渲染文本包含 mustNot 与伏笔回收章，且不含未来正文', () => {
    const parsed = parseConstraintBundle(bundle());
    const rendered = renderConstraintBundle(parsed.bundle);
    expect(rendered).toContain('不得在本章揭晓寄件人身份');
    expect(rendered).toMatch(/计划\s*第 18 章/);
    expect(rendered).not.toContain('未来');
  });

  it('分节渲染：一组一条，mustNot 恒在，且拼接结果与整段渲染一致', () => {
    const parsed = parseConstraintBundle(bundle());
    const sections = constraintBundleSections(parsed.bundle);
    expect(sections.map((section) => section.key)).toEqual([
      'mustNot',
      'mustKeep',
      'timeline',
      'openForeshadows',
      'recentEvents',
      'voice',
    ]);
    expect(sections.map((section) => section.text).join('\n')).toBe(renderConstraintBundle(parsed.bundle));

    // mustNot 为空时标题仍要在（主笔至少要收到「有硬约束这一类」的信号，不能整节消失）
    const empty = parseConstraintBundle({ ...bundle(), mustNot: [] });
    const first = constraintBundleSections(empty.bundle)[0];
    expect(first?.key).toBe('mustNot');
    expect(first?.text).toContain('【硬约束');
  });

  it('token 估算按 1 token≈1.7 字（上界）', () => {
    const parsed = parseConstraintBundle(bundle());
    const chars = canonicalJson(parsed.bundle).length;
    expect(constraintBundleTokens(parsed.bundle)).toBe(Math.ceil(chars / 1.7));
  });
});
