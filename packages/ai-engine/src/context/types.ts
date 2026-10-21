/**
 * 上下文组装器的公开契约（架构 §8.1 / PRD 7.3-B）。
 *
 * 设计边界：
 * - 本模块是**纯函数**：不读库、不调模型、不发 SSE；调用方把候选段传进来，
 *   把 `parts` 交给 PromptAssembler、把 `manifest` 落 `generations.context_manifest_json`；
 * - 6 类来源 + 提示词 + 输出预留；段内条目由调用方预先排序（`priority` 越大越保留）；
 * - 裁剪只发生在参考书/样本/召回/摘要；设定圣经、章纲、约束包、提示词核心不可裁。
 */
'use strict';

export type ContextSegmentKind =
  | 'bible'
  | 'outline'
  | 'constraint'
  | 'summary'
  | 'recall'
  | 'reference'
  | 'prompt'
  | 'sample'
  | 'output_reserve';

export interface ContextItem {
  readonly id: string;
  readonly content: string;
  /** 预计算 token（有则使用；缺省按 `ceil(chars × k)` 估算）。 */
  readonly tokens?: number;
  /** 同段内取舍优先级：数值越大越先保留。 */
  readonly priority?: number;
  readonly meta?: Record<string, unknown>;
}

export interface ConstraintSource {
  readonly hash?: string;
  /** S2 记忆官约束包；AI-05 v1 将整段视为受保护（内部字段裁剪归 S2-AI-06）。 */
  readonly items: readonly ContextItem[];
  readonly memoryDegraded?: boolean;
  readonly memoryModel?: string;
}

export interface ContextSources {
  /** 模型上下文窗口（token）。 */
  readonly modelWindow: number;
  /** token 估算系数 k（默认 1.7；可来自 model_configs.capabilities_json.token_ratio）。 */
  readonly k?: number;
  /** 设定圣经：人物卡 + 世界观 + 时间线 + 未回收伏笔。 */
  readonly bible: readonly ContextItem[];
  /** 当前章纲（六字段）+ 相邻章纲（前 1 后 1）。 */
  readonly outline: readonly ContextItem[];
  readonly constraint?: ConstraintSource | undefined;
  /** 近 5 章细摘要（调用方按新→旧排序）。 */
  readonly summaryDetail: readonly ContextItem[];
  /** 卷级摘要；摘要裁剪时退化到它。 */
  readonly summaryVolume?: ContextItem | undefined;
  /** 召回片段（已按相关度排序，最多取 8）。 */
  readonly recall: readonly ContextItem[];
  /** 参考书片段（已按相关度排序，最多取 12）。 */
  readonly reference: readonly ContextItem[];
  /** L3 原句样本（最多取 3）。 */
  readonly samples: readonly ContextItem[];
  /** L1/L2/L4/L5 提示词核心（受保护）。 */
  readonly promptCore: readonly ContextItem[];
  /** 输出预留；缺省按 usable×9% 且不低于缩放后的 5k 保护值。 */
  readonly outputReserveTokens?: number;
  /** 段级来源标识（版本 id / chunk id 等），写进 manifest。 */
  readonly sourceIds?: Partial<Record<ContextSegmentKind, string>>;
}

export interface ContextSegment {
  readonly kind: ContextSegmentKind;
  readonly sourceId: string | null;
  readonly tokens: number;
  /** 裁剪前该段全部候选的 token（含被 max-count 丢弃的条目）。 */
  readonly originalTokens: number;
  readonly count: number;
  readonly originalCount: number;
  readonly trimmed: boolean;
  readonly priority: number;
  readonly cacheable: boolean;
}

export interface BudgetLine {
  readonly kind: ContextSegmentKind;
  readonly priority: number;
  readonly targetTokens: number;
  readonly minTokens: number;
  readonly actualTokens: number;
  /** 实际占模型窗口的比例（不是占 usable 的比例）。 */
  readonly ratio: number;
  readonly count: number;
  readonly maxCount: number | null;
  readonly trimmed: boolean;
}

export interface ContextBudgetReport {
  readonly modelWindow: number;
  readonly usableTokens: number;
  readonly reservedOutputTokens: number;
  readonly inputBudget: number;
  readonly inputTokens: number;
  readonly totalTokens: number;
  readonly ratio: number;
  readonly lines: readonly BudgetLine[];
}

export type TrimReason = 'max-count' | 'ladder';

export interface TrimEvent {
  readonly kind: ContextSegmentKind;
  readonly reason: TrimReason;
  readonly fromCount: number;
  readonly toCount: number;
  readonly freedTokens: number;
}

export interface ContextManifest {
  /** payload 版本（架构 §9.6：payload_json 内嵌 v，读取走 migratePayload）。 */
  readonly version: 1;
  readonly segments: readonly ContextSegment[];
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly usableTokens: number;
  readonly reservedOutputTokens: number;
  readonly ratio: number;
  readonly modelWindow: number;
  readonly calibratedK: number;
  readonly constraintBundleHash?: string;
  readonly memoryDegraded: boolean;
  readonly memoryModel?: string;
  readonly trimmed: boolean;
  readonly budget: ContextBudgetReport;
  readonly trimLog: readonly TrimEvent[];
}

export interface ContextPart {
  readonly kind: ContextSegmentKind;
  readonly sourceId: string | null;
  readonly content: string;
  readonly tokens: number;
  readonly itemIds: readonly string[];
  readonly trimmed: boolean;
  readonly priority: number;
  readonly cacheable: boolean;
}

export type ContextWarningCode = 'E_CONTEXT_COMPRESSED' | 'E_STYLE_SAMPLES_TRIMMED';

export interface ContextWarningDetails {
  readonly trims: readonly TrimEvent[];
  readonly usableTokens: number;
  readonly inputTokens: number;
  readonly totalTokens: number;
}

export interface ContextWarning {
  readonly code: ContextWarningCode;
  readonly message: string;
  readonly details: ContextWarningDetails;
}

/** 与 §6.4 的 warning 帧同形；实际 SSE 序列化由 server 完成。 */
export interface SseWarningFrame {
  readonly event: 'warning';
  readonly data: ContextWarning;
}

export interface ContextBuildResult {
  readonly manifest: ContextManifest;
  /** 供 PromptAssembler 使用的段内容（不含 output_reserve）。 */
  readonly parts: readonly ContextPart[];
  /** 0..n；裁剪时首条为 E_CONTEXT_COMPRESSED，样本被裁时追加 E_STYLE_SAMPLES_TRIMMED。 */
  readonly warnings: readonly ContextWarning[];
}
