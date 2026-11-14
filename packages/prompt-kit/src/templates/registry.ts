/**
 * 提示词模板注册表（P0-1）——key / 槽位 / 变量 / 信任级别 / 输出契约的单一事实源。
 *
 * 此前同一份「有哪些模板」散在四处：DB `prompt_templates` 21 行、SQL 迁移种子、
 * `l1-l5.ts` 内置常量、设置页按 `layer` 的隐式选择；新增一个 key 要同时改
 * 白名单、resolver、迁移和 parity 测试。这里把它们收敛为一张表：
 *   - `variable-contracts.ts`（P0-4）从本表派生每个 key 的变量集合；
 *   - server `prompts/slot-map.ts`（P0-3）从本表派生展示元数据；
 *   - `ops/verify-prompt-registry.ts` 用本表核对 DB active key 集合；
 *   - `renderSeedSql()` 供新增 key 时生成播种语句（历史迁移不改，属既成事实）。
 *
 * `source:'code'` 的 6 条是硬编码 system 提示词，P1-5 会把它们迁进版本库并改成
 * `source:'db'`，届时不需要再改别处。
 *
 * 纯数据模块：不读库、不 import storage、不调模型。
 */
'use strict';

export type TemplateLayerCode = 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7';

export type TemplateRole =
  /** 参与 chapter_draft 的七层装配 */ 'assembled'
  /** 按 template_key 被某个任务单独调用 */ | 'task'
  /** 仅兜底 / 被强度渲染取代 */ | 'fallback'
  /** 已停用 */ | 'retired';

export type TemplateSource = 'db' | 'code';

export interface TemplateRegistryEntry {
  readonly key: string;
  readonly layer: TemplateLayerCode;
  /** 生效任务的人类可读名称。 */
  readonly taskKind: string;
  readonly source: TemplateSource;
  readonly role: TemplateRole;
  readonly participates: boolean;
  readonly editable: boolean;
  /** 参与的生成槽位（taskKind 标识）。 */
  readonly slots: readonly string[];
  /** 该 key 模板正文里用到的变量。 */
  readonly vars: readonly string[];
  /** 由 DATA_VAR_NAMES 派生：不可信数据，P1-4 会移到 user 段并加围栏。 */
  readonly dataVars: readonly string[];
  /** P1-3 输出契约注册名；null = 纯文本输出。 */
  readonly outputSchema: string | null;
  /** 代码里的常量位置：source:'code' 时是唯一来源，source:'db' 时是回落实现（排查用）。 */
  readonly codeLocation: string | null;
}

/** 来自用户输入 / 正文 / 参考书原文的变量：属于数据，不是指令。 */
export const DATA_VAR_NAMES: readonly string[] = [
  'body', 'chapterTitle', 'context', 'currentOutline', 'draft', 'feedback',
  'parentOutline', 'previousRecap', 'referenceCatalog', 'referenceDigest',
  'referenceExcerpts', 'researchBrief', 'samples', 'selection', 'sourceOutline',
  'summaries', 'userBrief',
];

const DATA_SET = new Set<string>(DATA_VAR_NAMES);

/** 按 key 的输出契约（P1-3 会据此选择解析器 / schema）。 */
const OUTPUT_SCHEMA_BY_KEY: Readonly<Record<string, string>> = {
  'L4.chapter_beat': 'chapterBeats',
  'L4.outline': 'outlineChapters',
  'L4.outline_candidates': 'outlineCandidates',
  'L4.outline_expand': 'outlineChapters',
  'L4.outline_refine': 'outlineChapters',
  'L4.fusion_plan': 'fusionPlan',
  'L4.sequel_recap': 'sequelRecap',
  'L4.sequel_summary': 'sequelSummary',
  'L4.sequel_threads': 'sequelThreads',
  'T.memory_extract': 'memoryExtract',
  'T.fullbook_audit': 'fullbookAudit',
  'T.archive_extract': 'archiveExtract',
  'T.archive_quick_extract': 'archiveQuickExtract',
  'T.retrieval_plan': 'retrievalPlan',
  'T.llm_checker': 'llmChecker',
};

interface Seed {
  readonly key: string;
  readonly layer: TemplateLayerCode;
  readonly taskKind: string;
  readonly role: TemplateRole;
  readonly slots?: readonly string[];
  readonly vars?: readonly string[];
  readonly source?: TemplateSource;
  readonly codeLocation?: string;
}

function build(seed: Seed): TemplateRegistryEntry {
  const source = seed.source ?? 'db';
  const participates = seed.role === 'assembled' || seed.role === 'task';
  const vars = [...(seed.vars ?? [])];
  return {
    key: seed.key,
    layer: seed.layer,
    taskKind: seed.taskKind,
    source,
    role: seed.role,
    participates,
    editable: participates,
    slots: seed.slots ?? (participates ? [seed.key] : []),
    vars,
    dataVars: vars.filter((name) => DATA_SET.has(name)),
    outputSchema: OUTPUT_SCHEMA_BY_KEY[seed.key] ?? null,
    codeLocation: seed.codeLocation ?? null,
  };
}

/** 21 条库内模板 + 6 条硬编码角色/旁路提示词。新增 key 只改这里。 */
export const TEMPLATE_REGISTRY: readonly TemplateRegistryEntry[] = [
  // ── 七层主模板 / 任务模板（DB 播种）──
  build({ key: 'L1.system', layer: 'L1', taskKind: '章节主笔 · 系统规则', role: 'assembled', slots: ['chapter_draft'] }),
  build({ key: 'L2.style', layer: 'L2', taskKind: '章节主笔 · 文风', role: 'assembled', slots: ['chapter_draft'] }),
  build({ key: 'L3.samples', layer: 'L3', taskKind: '风格样本（已停用）', role: 'retired' }),
  build({ key: 'L4.chapter_draft', layer: 'L4', taskKind: '章节主笔 · 写作任务', role: 'assembled', slots: ['chapter_draft'] }),
  build({
    key: 'L4.chapter_beat', layer: 'L4', taskKind: '章节拍点规划（精修档）', role: 'task',
    vars: ['chapterNo', 'characters', 'coreEvent', 'hook', 'infoGain', 'previousHook'],
  }),
  build({
    key: 'L4.continuation', layer: 'L4', taskKind: '续写', role: 'task',
    vars: ['nextBeat', 'sceneChange', 'summary', 'tail', 'wordTarget'],
  }),
  build({
    key: 'L4.fusion_plan', layer: 'L4', taskKind: '仿写融合方案', role: 'task',
    vars: [
      'orientation', 'orientationDirective', 'orientationLabel', 'planCount', 'planNo',
      'referenceCatalog', 'referenceDigest', 'referenceExcerpts', 'userBrief', 'workTitle',
    ],
  }),
  build({ key: 'L4.outline', layer: 'L4', taskKind: '章纲生成', role: 'task', vars: ['level', 'previousHook', 'workTitle'] }),
  build({
    key: 'L4.outline_candidates', layer: 'L4', taskKind: '大纲候选', role: 'task',
    vars: [
      'angle', 'angleDirective', 'candidateCount', 'candidateNo', 'chapterCount', 'level',
      'parentOutline', 'referenceDigest', 'referenceExcerpts', 'userBrief', 'workTitle',
    ],
  }),
  build({
    key: 'L4.outline_expand', layer: 'L4', taskKind: '大纲展开', role: 'task',
    vars: [
      'chapterCount', 'feedback', 'referenceDigest', 'referenceExcerpts', 'sourceLevel',
      'sourceOutline', 'targetLevel', 'workTitle',
    ],
  }),
  build({
    key: 'L4.outline_refine', layer: 'L4', taskKind: '大纲修改与细化', role: 'task',
    vars: [
      'currentOutline', 'feedback', 'level', 'mode', 'modeDirective', 'parentOutline',
      'referenceDigest', 'referenceExcerpts', 'workTitle',
    ],
  }),
  build({
    key: 'L4.sequel_recap', layer: 'L4', taskKind: '续写前情账本', role: 'task',
    vars: ['existingChapterCount', 'previousRecap', 'rangeFrom', 'rangeTo', 'summaries', 'workTitle'],
  }),
  build({
    key: 'L4.sequel_summary', layer: 'L4', taskKind: '续写逐章梗概', role: 'task',
    vars: ['body', 'chapterNo', 'chapterTitle', 'maxChars', 'workTitle'],
  }),
  build({
    key: 'L4.sequel_threads', layer: 'L4', taskKind: '续写未回收线索', role: 'task',
    vars: ['existingChapterCount', 'rangeFrom', 'rangeTo', 'summaries', 'workTitle'],
  }),
  build({ key: 'L4.style_revision', layer: 'L4', taskKind: '文风修订器', role: 'task' }),
  build({ key: 'L4.suggest_add_action', layer: 'L4', taskKind: '局部建议 · 加动作', role: 'task', vars: ['context', 'selection'] }),
  build({ key: 'L4.suggest_next_beats', layer: 'L4', taskKind: '局部建议 · 下文走向', role: 'task', vars: ['context', 'selection'] }),
  build({ key: 'L4.suggest_rewrite_dialogue', layer: 'L4', taskKind: '局部建议 · 重写对话', role: 'task', vars: ['context', 'selection'] }),
  build({ key: 'L5.negative', layer: 'L5', taskKind: '负面清单（由仿写强度渲染，全局模板不参与）', role: 'fallback' }),
  build({ key: 'L6.detection', layer: 'L6', taskKind: '文风检测规则（已停用）', role: 'retired' }),
  build({ key: 'L7.eval', layer: 'L7', taskKind: '真人感盲评模板（已停用）', role: 'retired' }),

  // ── 6 条任务提示词（P2-3a 已入库：库缺失时回落到 codeLocation 的常量）──
  build({
    key: 'T.memory_extract', layer: 'L4', taskKind: '记忆官 · 档案抽取', role: 'task', source: 'db',
    codeLocation: 'packages/ai-engine/src/pipeline/memory.ts:92',
  }),
  build({
    key: 'T.fullbook_audit', layer: 'L4', taskKind: '巡检 · 全书一致性', role: 'task', source: 'db',
    codeLocation: 'packages/ai-engine/src/pipeline/audit.ts:81',
  }),
  build({
    key: 'T.archive_extract', layer: 'L4', taskKind: '参考书档案抽取', role: 'task', source: 'db',
    codeLocation: 'packages/ai-engine/src/archive/prompts.ts:11',
  }),
  build({
    key: 'T.archive_quick_extract', layer: 'L4', taskKind: '参考书快抽', role: 'task', source: 'db',
    codeLocation: 'packages/ai-engine/src/archive/quick.ts:24',
  }),
  build({
    key: 'T.retrieval_plan', layer: 'L4', taskKind: '按需参考 · 检索规划', role: 'task', source: 'db',
    codeLocation: 'packages/ai-engine/src/chapter/retrieval-plan.ts:58',
  }),
  build({
    key: 'T.llm_checker', layer: 'L4', taskKind: 'LLM 一致性检查', role: 'task', source: 'db',
    codeLocation: 'packages/ai-engine/src/check/llm-checker.ts:54',
  }),
];

const BY_KEY = new Map(TEMPLATE_REGISTRY.map((entry) => [entry.key, entry]));

export function registryOf(key: string): TemplateRegistryEntry | null {
  return BY_KEY.get(key) ?? null;
}

/** 库内应存在的 key 集合（source:'db'）。 */
export function dbTemplateKeys(): readonly string[] {
  return TEMPLATE_REGISTRY.filter((entry) => entry.source === 'db').map((entry) => entry.key).sort();
}

/** 尚未入库的硬编码提示词（source:'code'）。 */
export function codeTemplateKeys(): readonly string[] {
  return TEMPLATE_REGISTRY.filter((entry) => entry.source === 'code').map((entry) => entry.key).sort();
}

/**
 * 生成新增 key 的播种语句骨架（历史迁移不改，属既成事实）。
 * 内容用占位注释，由具体迁移填入；这样新增 key 时不会漏掉 layer/name/scope。
 */
export function renderSeedSql(key: string): string | null {
  const entry = registryOf(key);
  if (entry === null) return null;
  const escape = (value: string): string => value.replace(/'/g, "''");
  return [
    `-- 由 prompt-kit TEMPLATE_REGISTRY 生成（key=${entry.key}）`,
    `INSERT INTO prompt_templates (layer, key, name, scope, status)`,
    `VALUES ('${entry.layer}', '${escape(entry.key)}', '${escape(entry.taskKind)}', 'global', 'active')`,
    `-- 唯一索引是 (layer, key) WHERE scope='global'，故不指定冲突目标`,
    `ON CONFLICT DO NOTHING;`,
  ].join('\n');
}
