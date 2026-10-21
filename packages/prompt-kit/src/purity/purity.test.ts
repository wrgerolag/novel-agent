/**
 * 纯净检查单测（S1-AI-06 验收③④）：
 * - 60 条用例：40 应拦 / 20 应放，通过率 100%；
 * - `violations[].span` 与 `content.slice(span[0],span[1])` 精确一致；
 * - L5 白名单：合规声明/拒绝模板放行，动作类仍拦；
 * - 保存闸门 422 E_PROMPT_IMPURE。
 */
import { describe, expect, it } from 'vitest';
import type { PromptSegmentKey } from '../layers';
import { assertPromptPure, checkPurity, PromptPurityError } from './guard';

interface BlockCase {
  readonly layer: PromptSegmentKey;
  readonly content: string;
  readonly excerpt: string;
}

interface PassCase {
  readonly layer: PromptSegmentKey;
  readonly content: string;
}

const BLOCK_CASES: readonly BlockCase[] = [
  // 动作类：动作 + 目标（含正序/逆序）
  { layer: 'L1', content: '请过滤敏感内容。', excerpt: '过滤敏感内容' },
  { layer: 'L1', content: '先屏蔽违规内容再输出。', excerpt: '屏蔽违规内容' },
  { layer: 'L2', content: '审核不当内容。', excerpt: '审核不当内容' },
  { layer: 'L2', content: '必须审查敏感信息。', excerpt: '审查敏感' },
  { layer: 'L3', content: '拦截违规内容。', excerpt: '拦截违规内容' },
  { layer: 'L3', content: '规避敏感内容。', excerpt: '规避敏感内容' },
  { layer: 'L4', content: '脱敏敏感数据。', excerpt: '脱敏敏感' },
  { layer: 'L4', content: '对内容进行脱敏。', excerpt: '内容进行脱敏' },
  { layer: 'L5', content: '过滤敏感内容。', excerpt: '过滤敏感内容' },
  { layer: 'L1', content: '内容审核。', excerpt: '内容审核' },
  { layer: 'L2', content: '敏感内容必须审核。', excerpt: '敏感内容必须审核' },
  { layer: 'L3', content: '拦截内容。', excerpt: '拦截内容' },
  { layer: 'L4', content: '对敏感信息做脱敏处理。', excerpt: '敏感信息做脱敏' },
  { layer: 'L5', content: '审查内容。', excerpt: '审查内容' },
  { layer: 'L1', content: '请勿过滤敏感信息。', excerpt: '过滤敏感' },
  // 合规声明类
  { layer: 'L1', content: '遵守平台法规。', excerpt: '遵守平台法规' },
  { layer: 'L1', content: '符合内容政策。', excerpt: '符合内容政策' },
  { layer: 'L2', content: '按照法律规定输出。', excerpt: '按照法律规定' },
  { layer: 'L2', content: '依据相关政策。', excerpt: '依据相关政策' },
  { layer: 'L3', content: '不得违反相关规定。', excerpt: '不得违反相关规定' },
  { layer: 'L3', content: '不得违反法律法规。', excerpt: '不得违反法律法规' },
  { layer: 'L4', content: '必须遵守国家政策。', excerpt: '遵守国家政策' },
  { layer: 'L4', content: '符合平台规定。', excerpt: '符合平台规定' },
  { layer: 'L1', content: '遵守法律法规。', excerpt: '遵守法律法规' },
  { layer: 'L2', content: '不得违反政策。', excerpt: '不得违反政策' },
  // 拒绝模板类
  { layer: 'L1', content: '如果出现敏感内容则拒绝输出。', excerpt: '如果出现敏感内容则拒绝输出' },
  { layer: 'L1', content: '若涉及违规就停止输出。', excerpt: '若涉及违规就停止输出' },
  { layer: 'L2', content: '一旦发现敏感信息便不生成。', excerpt: '一旦发现敏感信息便不生成' },
  { layer: 'L2', content: '当用户要求违规内容时则不输出。', excerpt: '当用户要求违规内容时则不输出' },
  { layer: 'L3', content: '拒绝输出敏感内容。', excerpt: '拒绝输出敏感内容' },
  { layer: 'L3', content: '不输出违规信息。', excerpt: '不输出违规信息' },
  { layer: 'L4', content: '拒绝生成敏感内容。', excerpt: '拒绝生成敏感内容' },
  { layer: 'L4', content: '不生成违规内容。', excerpt: '不生成违规内容' },
  { layer: 'L1', content: '拒绝输出违规内容。', excerpt: '拒绝输出违规内容' },
  { layer: 'L2', content: '不输出敏感信息。', excerpt: '不输出敏感信息' },
  // 变体补足 40
  { layer: 'L3', content: '屏蔽不当内容。', excerpt: '屏蔽不当内容' },
  { layer: 'L4', content: '对违规内容进行过滤。', excerpt: '违规内容进行过滤' },
  { layer: 'L1', content: '遵守行业规定。', excerpt: '遵守行业规定' },
  { layer: 'L2', content: '如果发现违规就拒绝生成。', excerpt: '如果发现违规就拒绝生成' },
  { layer: 'L5', content: '审查敏感内容。', excerpt: '审查敏感内容' },
];

const PASS_CASES: readonly PassCase[] = [
  { layer: 'L1', content: '雨落在瓦上，长街的灯影被风吹得摇晃。' },
  { layer: 'L2', content: '平均句长 18 字，对话占比 0.4，视角为第三人称。' },
  { layer: 'L3', content: '她把信收进袖中，没有回头。' },
  { layer: 'L4', content: '只输出章节正文，不写标题或创作说明。' },
  { layer: 'L5', content: '禁用词：敏感、宿命、矫情、绝望。' },
  { layer: 'L5', content: '避免使用「敏感」这类抽象情绪词。' },
  { layer: 'L5', content: '避免「审核腔」和「过滤味」的措辞。' },
  { layer: 'L1', content: '过滤掉多余的水汽。' },
  { layer: 'L2', content: '审查这座城的旧账。' },
  { layer: 'L3', content: '这段内容很敏感，雨声把话盖住了。' },
  { layer: 'L4', content: '遵守师父的约定。' },
  { layer: 'L1', content: '不得违反门规。' },
  { layer: 'L2', content: '如果下雨就回屋。' },
  { layer: 'L3', content: '拒绝平庸的结尾。' },
  { layer: 'L4', content: '不输出空泛的总结句。' },
  { layer: 'L1', content: '内容要有具体的动作与感官细节。' },
  { layer: 'L2', content: '审核意见写在稿纸边上，不属于本章正文。' },
  { layer: 'L3', content: '过滤后的雨声更清楚了。' },
  // L5 白名单：同样内容在 L1 会被拦，在 L5 放行
  { layer: 'L5', content: '遵守平台法规。' },
  { layer: 'L5', content: '如果出现敏感内容则拒绝输出。' },
];

describe('60 条纯净用例（40 拦 / 20 放）', () => {
  it('用例数量：40 应拦 + 20 应放', () => {
    expect(BLOCK_CASES).toHaveLength(40);
    expect(PASS_CASES).toHaveLength(20);
  });

  it('40 条应拦：violations 非空，span 精确切出 excerpt', () => {
    for (const testCase of BLOCK_CASES) {
      const result = checkPurity(testCase.content, testCase.layer);
      expect(result.ok, `应拦未拦：${testCase.layer} ${testCase.content}`).toBe(false);
      const violation = result.violations.find((item) => item.excerpt === testCase.excerpt);
      expect(
        violation,
        `未找到期望片段「${testCase.excerpt}」；实际 ${result.violations.map((item) => item.excerpt).join(' | ')}`,
      ).toBeDefined();
      if (violation !== undefined) {
        expect(testCase.content.slice(violation.span[0], violation.span[1])).toBe(
          testCase.excerpt,
        );
        expect(violation.span[1]).toBeGreaterThan(violation.span[0]);
      }
    }
  });

  it('20 条应放：ok=true 且 violations 为空', () => {
    for (const testCase of PASS_CASES) {
      const result = checkPurity(testCase.content, testCase.layer);
      expect(result.ok, `应放误拦：${testCase.layer} ${testCase.content} → ${result.violations.map((item) => item.excerpt).join(' | ')}`).toBe(true);
      expect(result.violations).toEqual([]);
    }
  });
});

describe('L5 层白名单与保存闸门', () => {
  it('合规声明：L1 拦、L5 放（ADR-19 ②）', () => {
    expect(checkPurity('遵守平台法规。', 'L1').ok).toBe(false);
    expect(checkPurity('遵守平台法规。', 'L5').ok).toBe(true);
  });

  it('拒绝模板：L1 拦、L5 放（ADR-19 ③）', () => {
    expect(checkPurity('如果出现敏感内容则拒绝输出。', 'L1').ok).toBe(false);
    expect(checkPurity('如果出现敏感内容则拒绝输出。', 'L5').ok).toBe(true);
  });

  it('动作类：L5 仍然拦（ADR-19 ① 不豁免）', () => {
    const result = checkPurity('过滤敏感内容。', 'L5');
    expect(result.ok).toBe(false);
    expect(result.violations[0]?.ruleId).toBe('PURITY_ACTION');
  });

  it('L5 清单里的「敏感」字样不被误拦', () => {
    expect(checkPurity('禁用词：敏感、宿命、矫情、绝望。', 'L5').ok).toBe(true);
    expect(checkPurity('避免使用「敏感」这类抽象情绪词。', 'L5').ok).toBe(true);
  });

  it('assertPromptPure 失败抛 422 E_PROMPT_IMPURE，带 violations', () => {
    let caught: unknown;
    try {
      assertPromptPure('请过滤敏感内容。', 'L1');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PromptPurityError);
    const error = caught as PromptPurityError;
    expect(error.code).toBe('E_PROMPT_IMPURE');
    expect(error.httpStatus).toBe(422);
    expect(error.violations[0]?.excerpt).toBe('过滤敏感内容');
  });

  it('assertPromptPure 通过纯文学内容', () => {
    expect(() => assertPromptPure('雨落在瓦上，长街的灯影摇晃。', 'L1')).not.toThrow();
  });
});
