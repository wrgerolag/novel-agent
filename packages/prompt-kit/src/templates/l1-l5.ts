/**
 * L1–L5 内置模板（PRD 7.4）。
 *
 * 只提供**文学表达层**的模板；不包含任何内容审核/敏感词/合规指令。
 * L1/L2/L5 属于稳定前缀（cacheable），L3/L4 属于动态后缀。
 * 模板里的 `{{var}}` 由 `renderTemplate` 渲染；未渲染的模板不能直接发给模型。
 */
'use strict';

import { renderNegativeListByStrength, type NegativeListVariant } from './negative-list';

export interface BuiltInTemplate {
  readonly layer: 'L1' | 'L2' | 'L3' | 'L4' | 'L5';
  readonly versionId: string;
  readonly content: string;
  readonly cacheable: boolean;
}

export const L1_SYSTEM_TEMPLATE = `你是{{genre}}题材小说的主笔，以{{pov}}视角写作。

硬规则：
1. 只写当前章节，正文中不出现解释性旁白（如“以下是本章”）。
2. 严格遵守设定圣经、已确认大纲与当前章纲，不擅自改变世界规则与人物既定事实。
3. 可以借鉴参考书的风格与结构，不整段照搬原句。
4. 用具体动作、感官与场景推进叙事，避免抽象总结和直接说教。
5. 章末停在有张力的位置，不用总结句收尾。`;

export const L2_STYLE_TEMPLATE = `写作风格（同一作品内稳定）：
- 平均句长 {{avgSentenceLen}} 字；句长变异系数不低于 {{sentenceCv}}。
- 对话占比 {{dialogueRatio}}；比喻密度 {{metaphorDensity}}。
- 成语密度 {{idiomDensity}}；叙事视角 {{pov}}。
- 段落节奏：{{paragraphRhythm}}。
只执行以上可量化特征，不追加额外文风说明。`;

export const L3_SAMPLE_TEMPLATE = `以下样本只用于语感与节奏参考，不照搬其中的情节、人物或原句：
{{samples}}`;

export const L4_CHAPTER_TEMPLATE = `任务：写{{chapterTitle}}（第{{chapterNo}}章），目标 {{wordTarget}} 字。
本章核心事件：{{coreEvent}}
出场人物：{{characters}}
信息增量：{{infoGain}}
章末悬念：{{hook}}
{{structureInstruction}}
只输出章节正文，不写标题、注释或创作说明。`;

export type L4TaskKind =
  | 'chapter_draft'
  | 'outline'
  | 'continuation'
  | 'rewrite'
  | 'polish'
  | 'import_check'
  | 'memory_extract'
  | 'fullbook_audit';

export interface L4TaskTemplate {
  readonly taskKind: L4TaskKind;
  readonly versionId: string;
  readonly content: string;
  readonly cacheable: false;
  /** 记忆/巡检等结构化任务必须绑定 JSON Schema。 */
  readonly jsonSchemaBound: boolean;
}

export const BUILT_IN_L4_TASK_TEMPLATES: Readonly<Record<L4TaskKind, L4TaskTemplate>> = {
  chapter_draft: {
    taskKind: 'chapter_draft',
    versionId: 'builtin-l4-chapter-v1',
    content: L4_CHAPTER_TEMPLATE,
    cacheable: false,
    jsonSchemaBound: false,
  },
  outline: {
    taskKind: 'outline',
    versionId: 'builtin-l4-outline-v1',
    content: `任务：为第{{chapterNo}}章生成章纲。
六字段：章号、核心事件、出场人物、信息增量、章末悬念、目标字数。
上一章末尾：{{previousHook}}
只输出章纲条目，不写正文。`,
    cacheable: false,
    jsonSchemaBound: false,
  },
  continuation: {
    taskKind: 'continuation',
    versionId: 'builtin-l4-continuation-v1',
    content: `任务：从以下片段之后续写 {{wordTarget}} 字，保持人物、时间线与文风一致，不重述前文。
片段：{{tail}}`,
    cacheable: false,
    jsonSchemaBound: false,
  },
  rewrite: {
    taskKind: 'rewrite',
    versionId: 'builtin-l4-rewrite-v1',
    content: `任务：改写以下段落，只改语言与节奏，不改剧情、人物与事实。
原文：{{draft}}
本次重点：{{rewriteFocus}}`,
    cacheable: false,
    jsonSchemaBound: false,
  },
  polish: {
    taskKind: 'polish',
    versionId: 'builtin-l4-polish-v1',
    content: `任务：润色以下段落，删除套话与重复表达，保持剧情不变。
原文：{{draft}}`,
    cacheable: false,
    jsonSchemaBound: false,
  },
  import_check: {
    taskKind: 'import_check',
    versionId: 'builtin-l4-import-check-v1',
    content: `任务：检查导入旧稿的章节结构，列出疑似分章错误与缺失字段。
只输出 JSON，遵循以下字段说明：{{jsonSchema}}`,
    cacheable: false,
    jsonSchemaBound: true,
  },
  memory_extract: {
    taskKind: 'memory_extract',
    versionId: 'builtin-l4-memory-v1',
    content: `任务：从全书记忆文件中提取当前章约束包。只输出符合以下 JSON Schema 的 JSON：
{{jsonSchema}}
事实以输入为准，不臆造未来剧情。`,
    cacheable: false,
    jsonSchemaBound: true,
  },
  fullbook_audit: {
    taskKind: 'fullbook_audit',
    versionId: 'builtin-l4-audit-v1',
    content: `任务：对照全书记忆文件检查当前稿的事实一致性。只输出符合以下 JSON Schema 的 JSON：
{{jsonSchema}}
每条问题必须给出双方依据。`,
    cacheable: false,
    jsonSchemaBound: true,
  },
};

/** L1–L5 内置模板；L4 默认指向章节初稿模板，完整任务集见上表。 */
export const BUILT_IN_TEMPLATES: Readonly<Record<'L1' | 'L2' | 'L3' | 'L4' | 'L5', BuiltInTemplate>> = {
  L1: {
    layer: 'L1',
    versionId: 'builtin-l1-v1',
    content: L1_SYSTEM_TEMPLATE,
    cacheable: true,
  },
  L2: {
    layer: 'L2',
    versionId: 'builtin-l2-v1',
    content: L2_STYLE_TEMPLATE,
    cacheable: true,
  },
  L3: {
    layer: 'L3',
    versionId: 'builtin-l3-v1',
    content: L3_SAMPLE_TEMPLATE,
    cacheable: false,
  },
  L4: {
    layer: 'L4',
    versionId: BUILT_IN_L4_TASK_TEMPLATES.chapter_draft.versionId,
    content: BUILT_IN_L4_TASK_TEMPLATES.chapter_draft.content,
    cacheable: false,
  },
  L5: {
    layer: 'L5',
    versionId: 'builtin-l5-v1',
    content: renderNegativeListByStrength('mid'),
    cacheable: true,
  },
};

export type { NegativeListVariant };
