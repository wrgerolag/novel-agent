/**
 * 极简模板渲染：只做 `{{var}}` 替换，不做表达式/循环/条件。
 *
 * 模板是资产，渲染必须是确定性的纯函数；缺变量默认直接报错（避免把
 * `{{wordTarget}}` 原样发给模型）。
 */
'use strict';

export type TemplateVars = Readonly<Record<string, string | number | boolean | null>>;

export class TemplateRenderError extends Error {
  readonly code = 'E_TEMPLATE_VAR_MISSING' as const;
  readonly httpStatus = 400;
  readonly missing: readonly string[];

  constructor(missing: readonly string[]) {
    super(`模板缺少变量：${missing.join(', ')}`);
    this.name = 'TemplateRenderError';
    this.missing = missing;
  }
}

export interface RenderTemplateOptions {
  /** false：保留缺失占位符（预览用）；默认 true：缺失即报错。 */
  readonly strict?: boolean;
}

export function renderTemplate(
  template: string,
  vars: TemplateVars,
  options: RenderTemplateOptions = {},
): string {
  const missing = new Set<string>();
  const rendered = template.replace(/\{\{(\w+)\}\}/g, (_match, rawName: string) => {
    const value = vars[rawName];
    if (value === undefined) {
      missing.add(rawName);
      return options.strict === false ? `{{${rawName}}}` : '';
    }
    return value === null ? '' : String(value);
  });
  if (options.strict !== false && missing.size > 0) {
    throw new TemplateRenderError([...missing].sort());
  }
  return rendered;
}
