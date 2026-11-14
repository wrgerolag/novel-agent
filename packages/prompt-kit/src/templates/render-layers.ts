/**
 * P0-2：主链提示词层的统一渲染入口。
 *
 * 此前 `chapter_draft` 的 `vars` 只进 `bundleHash` 与预算，`assemblePrompt` 直接把
 * `layer.content` 原文发给模型：模板里写 `{{genre}}` 就会把字面的 `{{genre}}` 送出去。
 * L1 升级为含变量的内置规则后，这一层必须和渲染成对落地。
 *
 * 这里是纯函数，便于快照单测（渲染后不得残留 `{{`；缺变量必须抛错），
 * 运行时由 `server/chapter/runtime.ts` 在 `assemblePrompt` 之前调用。
 */
'use strict';

import { renderTemplate, type TemplateVars } from './render';

export interface RenderablePromptLayer {
  readonly versionId: string;
  readonly content: string;
}

/**
 * 对每层 content 做 strict 渲染：缺变量抛 `TemplateRenderError`，
 * 绝不把未替换的占位符发给模型。versionId 与层顺序保持不变。
 */
export function renderPromptLayers(
  layers: Readonly<Record<string, RenderablePromptLayer>>,
  vars: TemplateVars,
): Record<string, RenderablePromptLayer> {
  const result: Record<string, RenderablePromptLayer> = {};
  for (const [key, layer] of Object.entries(layers)) {
    result[key] = { versionId: layer.versionId, content: renderTemplate(layer.content, vars) };
  }
  return result;
}
