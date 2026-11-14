/**
 * P0-4 变量契约单测：契约覆盖、提取、三类保存结果。
 * 纯函数，不读库、不联网。
 */
'use strict';

import { describe, expect, it } from 'vitest';

import { dbTemplateKeys } from './registry';
import {
  extractTemplateVars,
  validateTemplateContent,
  variableContractOf,
} from './variable-contracts';

/**
 * 库内 key 直接从注册表派生（P2-3a：6 条任务提示词入库后是 27 条）。
 * 这里不再手写清单——手写的清单在新增 key 时会静默漏掉契约。
 */
const DB_KEYS = dbTemplateKeys();

const FUSION = [
  '{{planNo}}/{{planCount}} {{orientation}} {{orientationLabel}} {{orientationDirective}}',
  '{{workTitle}} {{userBrief}} {{referenceCatalog}} {{referenceDigest}} {{referenceExcerpts}}',
].join(' ');

describe('变量契约', () => {
  it('27 条库内 key 全部有契约，且 allowedVars 覆盖 requiredVars', () => {
    for (const key of DB_KEYS) {
      const contract = variableContractOf(key);
      expect(contract, key).not.toBeNull();
      for (const required of contract?.requiredVars ?? []) {
        expect(contract?.allowedVars, key).toContain(required);
      }
    }
    expect(DB_KEYS).toHaveLength(27);
  });

  it('6 条任务提示词是纯 system 文案：任何占位符都会被拒（含已知变量名）', () => {
    for (const key of ['T.memory_extract', 'T.fullbook_audit', 'T.archive_extract', 'T.archive_quick_extract', 'T.retrieval_plan', 'T.llm_checker']) {
      const contract = variableContractOf(key);
      expect(contract, key).not.toBeNull();
      expect(contract?.requiredVars, key).toEqual([]);
      expect(contract?.allowedVars, key).toEqual([]);
      expect(validateTemplateContent(key, '正文 {{typo}}').valid, key).toBe(false);
      // 已知变量名也不行：这些文案不经过渲染器，写了就是字面量发给模型
      expect(validateTemplateContent(key, '第 {{chapterNo}} 章').valid, key).toBe(false);
      expect(validateTemplateContent(key, '纯文案，没有占位符。').valid, key).toBe(true);
    }
  });

  it('未登记的 key 放行（P0-1 注册表补全后不再有空档）', () => {
    expect(variableContractOf('L4.new_task')).toBeNull();
    expect(validateTemplateContent('L4.new_task', '任意 {{whatever}}').valid).toBe(true);
  });

  it('提取占位符去重且排序，与 render.ts 使用同一套 \\w 规则', () => {
    expect(extractTemplateVars('{{b}} {{a}} {{b}} {{not-valid}}')).toEqual(['a', 'b']);
  });

  it('保留全部必需变量 → 放行；额外使用已登记变量也放行', () => {
    expect(validateTemplateContent('L4.fusion_plan', FUSION)).toEqual({ valid: true });
    expect(validateTemplateContent('L4.fusion_plan', `${FUSION} {{chapterNo}}`)).toEqual({ valid: true });
  });

  it('删掉 {{referenceDigest}} → E_TEMPLATE_VAR_REQUIRED 并列出缺失项', () => {
    const result = validateTemplateContent(
      'L4.fusion_plan',
      FUSION.replace('{{referenceDigest}}', '摘要写在这里'),
    );
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error('unreachable');
    expect(result.code).toBe('E_TEMPLATE_VAR_REQUIRED');
    expect(result.missingVars).toEqual(['referenceDigest']);
    expect(result.message).toContain('referenceDigest');
  });

  it('写入拼错的 {{typo}} → E_TEMPLATE_VAR_UNKNOWN；同时缺变量时以未知变量为先', () => {
    const typo = validateTemplateContent('L4.chapter_draft', '写章节 {{typo}}');
    expect(typo.valid).toBe(false);
    if (typo.valid) throw new Error('unreachable');
    expect(typo.code).toBe('E_TEMPLATE_VAR_UNKNOWN');
    expect(typo.unknownVars).toEqual(['typo']);

    const both = validateTemplateContent('L4.fusion_plan', '写章节 {{typo}}');
    expect(both.valid).toBe(false);
    if (both.valid) throw new Error('unreachable');
    expect(both.code).toBe('E_TEMPLATE_VAR_UNKNOWN');
    expect(both.missingVars.length).toBeGreaterThan(0);
  });

  it('不使用占位符的模板仍可保存纯文本', () => {
    expect(validateTemplateContent('L1.system', '你是小说主笔，只写当前章节。')).toEqual({ valid: true });
    expect(validateTemplateContent('L5.negative', '不要堆套话。')).toEqual({ valid: true });
  });
});
