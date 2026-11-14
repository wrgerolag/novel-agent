/**
 * 模板变量契约（P0-4）。
 *
 * 背景：保存模板只校验「内容非空」，作者删掉 `{{referenceDigest}}` 不会报错，
 * 只是静默丢失参考书资料；写错成 `{{typo}}` 也会原样发给模型。
 * 这里给每个 key 声明变量集合，保存时做纯函数校验：
 *   - 出现契约外的占位符 → E_TEMPLATE_VAR_UNKNOWN（拼写错误）
 *   - 缺少必需占位符 → E_TEMPLATE_VAR_REQUIRED（静默丢资料）
 *
 * 契约是「按 key 声明」的，不是运行时从当前版本反推：否则删掉变量会被当成新契约放行。
 * P0-1 起，key 与变量清单由 `registry.ts` 单一事实源提供，本文件只负责校验逻辑；
 * 新增 key 只需改注册表一处。
 *
 * 纯函数：不读库、不 import storage、不依赖渲染器。
 */
'use strict';

import { TEMPLATE_REGISTRY } from './registry';

export interface TemplateVariableContract {
  /** 保存时必须保留的占位符；删掉即 422。 */
  readonly requiredVars: readonly string[];
  /** 允许出现的占位符；契约外一律 422。 */
  readonly allowedVars: readonly string[];
}

export type TemplateVariableViolation =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly code: 'E_TEMPLATE_VAR_UNKNOWN' | 'E_TEMPLATE_VAR_REQUIRED';
      readonly message: string;
      readonly unknownVars: readonly string[];
      readonly missingVars: readonly string[];
    };

/**
 * 全局已知变量名池：来自 21 条生效模板正文 + 内置常量 + 模板外追加块。
 * 每 key 的 allowedVars = 该 key 的变量 ∪ 本池，允许作者在同一任务内增补已有变量，
 * 但任何拼错的 `{{xxx}}` 都过不去。
 */
const KNOWN_VARS = [
  'angle', 'angleDirective', 'batchNo', 'body', 'candidateCount', 'candidateNo',
  'chapterCount', 'chapterNo', 'chapterTitle', 'characters', 'context', 'coreEvent',
  'currentOutline', 'dialogueRatio', 'draft', 'existingChapterCount', 'feedback',
  'genre', 'hook', 'idiomDensity', 'infoGain', 'jsonSchema', 'level', 'maxChars',
  'metaphorDensity', 'mode', 'modeDirective', 'nextBeat', 'orientation',
  'orientationDirective', 'orientationLabel', 'paragraphRhythm', 'parentOutline',
  'planCount', 'planNo', 'pov', 'previousHook', 'previousRecap', 'rangeFrom',
  'rangeTo', 'referenceCatalog', 'referenceDigest', 'referenceExcerpts',
  'researchBrief', 'rewriteFocus', 'samples', 'sceneChange', 'selection',
  'sentenceCv', 'sourceLevel', 'sourceOutline', 'structureInstruction',
  'summaries', 'summary', 'tail', 'targetLevel', 'userBrief', 'wordTarget',
  'workTitle',
] as const;

/**
 * 每个 key 的变量集合直接取自注册表（P0-1 单一事实源）。
 * 只登记 `source:'db'` 的模板：硬编码提示词尚未入库，保存路径不会遇到它们。
 */
const VARS_BY_KEY: Readonly<Record<string, readonly string[]>> = (() => {
  const out: Record<string, readonly string[]> = {};
  for (const entry of TEMPLATE_REGISTRY) {
    if (entry.source === 'db') out[entry.key] = entry.vars;
  }
  return out;
})();

/**
 * 不做变量渲染的 key：这 6 条任务提示词由调用方把数据放进 **user 消息**，
 * system 文案原样发送。所以它们连「已知变量」也不接受——写了 `{{chapterNo}}`
 * 只会把六个大括号原样发给模型，必须拦下来。
 */
const NO_VAR_KEYS: ReadonlySet<string> = new Set([
  'T.memory_extract',
  'T.fullbook_audit',
  'T.archive_extract',
  'T.archive_quick_extract',
  'T.retrieval_plan',
  'T.llm_checker',
]);

export function variableContractOf(key: string): TemplateVariableContract | null {
  const keyVars = VARS_BY_KEY[key];
  if (keyVars === undefined) return null;
  if (NO_VAR_KEYS.has(key)) return { requiredVars: [], allowedVars: [] };
  const required = [...keyVars].sort();
  const allowed = [...new Set([...KNOWN_VARS, ...required])].sort();
  return { requiredVars: required, allowedVars: allowed };
}

/** 提取模板内容里所有 `{{var}}`，去重排序。与 render.ts 的正则保持一致。 */
export function extractTemplateVars(content: string): readonly string[] {
  const found = new Set<string>();
  const pattern = /\{\{(\w+)\}\}/g;
  let match: RegExpExecArray | null = pattern.exec(content);
  while (match !== null) {
    found.add(match[1] ?? '');
    match = pattern.exec(content);
  }
  return [...found].sort();
}

/**
 * 校验一份待保存的模板内容。
 * 未登记的 key 返回 valid（由 P0-1 注册表补全后不会再有空档），避免阻塞新增模板。
 */
export function validateTemplateContent(key: string, content: string): TemplateVariableViolation {
  const contract = variableContractOf(key);
  if (contract === null) return { valid: true };
  const used = extractTemplateVars(content);
  const unknownVars = used.filter((name) => !contract.allowedVars.includes(name));
  const missingVars = contract.requiredVars.filter((name) => !used.includes(name));
  if (unknownVars.length === 0 && missingVars.length === 0) return { valid: true };
  const code = unknownVars.length > 0 ? 'E_TEMPLATE_VAR_UNKNOWN' : 'E_TEMPLATE_VAR_REQUIRED';
  const parts: string[] = [];
  if (unknownVars.length > 0) parts.push(`未登记的变量：${unknownVars.join(', ')}`);
  if (missingVars.length > 0) parts.push(`缺少必需变量：${missingVars.join(', ')}`);
  return {
    valid: false,
    code,
    message: `${key} 模板变量契约校验未通过：${parts.join('；')}`,
    unknownVars,
    missingVars,
  };
}
