/**
 * P0-2 主链渲染快照：渲染后不得残留 {{，缺变量必须报错，版本来源不得丢。
 */
'use strict';

import { describe, expect, it } from 'vitest';

import { renderPromptLayers } from './render-layers';
import { TemplateRenderError } from './render';

const LAYERS = {
  L1: { versionId: 'pv-l1-2', content: '你是{{genre}}题材小说的主笔，以{{pov}}视角写作。' },
  L2: { versionId: 'pv-l2-4', content: '文风：比喻每章至多两处。' },
  L5: { versionId: 'builtin-l5:medium', content: '别让全章都是十几字短句。' },
  L4: { versionId: 'pv-l4-1', content: '写第 {{chapterNo}} 章，目标 {{wordTarget}} 字。' },
};

const VARS = {
  genre: '性转',
  pov: '第一人称',
  chapterNo: 12,
  wordTarget: 3400,
};

describe('主链提示词统一渲染', () => {
  it('四层全部渲染，文本里不再有 {{，versionId 与层顺序保留', () => {
    const rendered = renderPromptLayers(LAYERS, VARS);
    expect(Object.keys(rendered)).toEqual(['L1', 'L2', 'L5', 'L4']);
    for (const layer of Object.values(rendered)) {
      expect(layer.content).not.toContain('{{');
    }
    expect(rendered.L1?.content).toBe('你是性转题材小说的主笔，以第一人称视角写作。');
    expect(rendered.L4?.content).toBe('写第 12 章，目标 3400 字。');
    expect(rendered.L1?.versionId).toBe('pv-l1-2');
    expect(rendered.L2?.versionId).toBe('pv-l2-4');
  });

  it('缺变量抛 TemplateRenderError，并列出缺失项（不会把占位符发给模型）', () => {
    expect(() => renderPromptLayers(LAYERS, { chapterNo: 1, wordTarget: 1000 })).toThrow(
      TemplateRenderError,
    );
    try {
      renderPromptLayers(LAYERS, { chapterNo: 1, wordTarget: 1000 });
    } catch (error) {
      expect((error as TemplateRenderError).code).toBe('E_TEMPLATE_VAR_MISSING');
      expect((error as TemplateRenderError).missing).toEqual(['genre', 'pov']);
    }
  });

  it('null 值渲染为空串而非字面 null', () => {
    const rendered = renderPromptLayers({ L1: { versionId: 'v', content: '题材：{{genre}}。' } }, { genre: null });
    expect(rendered.L1?.content).toBe('题材：。');
  });

  it('未使用变量的层逐字不变（v1 占位句回滚后行为一致）', () => {
    const rendered = renderPromptLayers(
      { L1: { versionId: 'builtin-l1', content: '你是小说主笔，只写当前章节。' } },
      VARS,
    );
    expect(rendered.L1?.content).toBe('你是小说主笔，只写当前章节。');
  });
});
