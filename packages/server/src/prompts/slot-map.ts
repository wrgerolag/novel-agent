/**
 * 提示词模板的展示元数据（P0-3 建，P0-1 起由注册表派生）。
 *
 * 目的：设置页此前按 `layer` 取 `find` 的第一条，L4 会稳定命中 `L4.chapter_beat`，
 * 导致「编辑 L4 模板 / A/B 版本下拉」操作的是拍点规划模板而非章节主笔模板。
 *
 * P0-1 之后这里不再硬编码 key：`TEMPLATE_REGISTRY` 是唯一事实源，本文件只做
 * 「注册表 → HTTP 展示字段」的投影，新增模板只需改注册表一处。
 * 本文件不改变运行时装配行为。
 */
'use strict';

import { TEMPLATE_REGISTRY, type TemplateRole } from '@novel/prompt-kit';
import { AB_TEMPLATE_KEY, DEFAULT_PROMPT_KEY_BY_LAYER } from '@novel/shared-types';

export { AB_TEMPLATE_KEY, DEFAULT_PROMPT_KEY_BY_LAYER };

export type PromptTemplateRole = TemplateRole;

export interface PromptSlotMeta {
  /** 生效任务的人类可读名称，用于下拉与标注。 */
  readonly taskKind: string;
  /** 是否参与生成（装配或任务调用）。 */
  readonly participates: boolean;
  readonly role: PromptTemplateRole;
  /** 是否允许在设置页保存新版本；空转模板禁止编辑，避免「保存即生效」的假成功。 */
  readonly editable: boolean;
}

/** 由注册表派生；只投影已入库模板（source:'code' 的尚未在版本库里，UI 不展示）。 */
export const PROMPT_SLOT_MAP: Readonly<Record<string, PromptSlotMeta>> = (() => {
  const out: Record<string, PromptSlotMeta> = {};
  for (const entry of TEMPLATE_REGISTRY) {
    if (entry.source !== 'db') continue;
    out[entry.key] = {
      taskKind: entry.taskKind,
      participates: entry.participates,
      role: entry.role,
      editable: entry.editable,
    };
  }
  return out;
})();

export function slotMetaOf(key: string): PromptSlotMeta | null {
  return PROMPT_SLOT_MAP[key] ?? null;
}
