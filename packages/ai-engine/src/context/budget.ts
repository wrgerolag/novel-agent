/**
 * 上下文预算表（架构 §8.1，128k 窗口口径）。
 *
 * `usable = window × 0.8`；目标占比与最小保护值都按 usable 缩放（128k 为基准）。
 * **目标占比不是硬上限**：受保护段（圣经/章纲/约束包/提示词核心/输出预留）
 * 按实际内容占用，剩余预算才由可裁段按阶梯让出——这是「宁可少给参考书，
 * 也不裁设定」的落地。
 *
 * L1–L5 的 12% 在本实现拆成：
 * - `prompt`（L1/L2/L4/L5，8%，受保护，min 3k）
 * - `sample`（L3 样本，3%，可裁 5→3→2→1，条数上限由仿写强度决定）
 * 这样裁剪阶梯的「样本」才是独立可观测、可发 `E_STYLE_SAMPLES_TRIMMED` 的段。
 */
'use strict';

import type { ContextSegmentKind } from './types';

export interface BudgetSpec {
  readonly kind: ContextSegmentKind;
  readonly priority: number;
  readonly ratio: number;
  readonly minTokens: number;
  readonly cacheable: boolean;
  /** 段内最大条数（null = 不限）。 */
  readonly maxCount: number | null;
  /** 裁剪阶梯的候选条数（summary 用 0 表示「只留卷级」）。 */
  readonly trimCounts: readonly number[];
}

/** 128k 采用十进制口径（128,000 → usable 102,400），与架构 §8.1 表的 22.5k 对齐。 */
export const REFERENCE_BASE_WINDOW = 128_000;

export const BUDGET_SPECS: Readonly<Record<ContextSegmentKind, BudgetSpec>> = {
  bible: {
    kind: 'bible',
    priority: 1,
    ratio: 0.22,
    minTokens: 4_000,
    cacheable: true,
    maxCount: null,
    trimCounts: [],
  },
  outline: {
    kind: 'outline',
    priority: 2,
    ratio: 0.08,
    minTokens: 1_500,
    cacheable: false,
    maxCount: null,
    trimCounts: [],
  },
  constraint: {
    kind: 'constraint',
    priority: 3,
    ratio: 0.03,
    minTokens: 2_500,
    cacheable: false,
    maxCount: null,
    trimCounts: [],
  },
  /** 上一章全文：必需段（Pagekin A-02），不可裁剪；超限显式失败。 */
  previous_chapter: {
    kind: 'previous_chapter',
    priority: 4,
    ratio: 0.12,
    minTokens: 2_000,
    cacheable: false,
    maxCount: 1,
    trimCounts: [],
  },
  /** 后续计划边界：只作「不得提前」约束（A-03），可裁。 */
  future_plan: {
    kind: 'future_plan',
    priority: 5,
    ratio: 0.02,
    minTokens: 200,
    cacheable: false,
    maxCount: 1,
    trimCounts: [1, 0],
  },
  /** 活跃叙事线索（伏笔/剧情线，A-04），可裁。 */
  threads: {
    kind: 'threads',
    priority: 6,
    ratio: 0.02,
    minTokens: 200,
    cacheable: false,
    maxCount: 6,
    trimCounts: [6, 3, 1, 0],
  },
  summary: {
    kind: 'summary',
    priority: 7,
    ratio: 0.14,
    minTokens: 3_000,
    cacheable: false,
    maxCount: 5,
    trimCounts: [0],
  },
  recall: {
    kind: 'recall',
    priority: 8,
    ratio: 0.10,
    minTokens: 2_000,
    cacheable: false,
    maxCount: 8,
    trimCounts: [8, 5, 0],
  },
  reference: {
    kind: 'reference',
    priority: 9,
    /** v1.7：0.07 → 0.04，让出 0.03 给素材段（素材是作者手工精选并标来源，比自动检索更可信）。 */
    ratio: 0.04,
    minTokens: 1_000,
    cacheable: false,
    maxCount: 12,
    trimCounts: [12, 6, 3, 0],
  },
  prompt: {
    kind: 'prompt',
    priority: 10,
    ratio: 0.08,
    minTokens: 3_000,
    cacheable: true,
    maxCount: null,
    trimCounts: [],
  },
  sample: {
    kind: 'sample',
    priority: 11,
    ratio: 0.03,
    minTokens: 0,
    cacheable: false,
    /**
     * 上限取「重」档的 5 段（PRD 7.4：轻 1–2 / 中 2–3 / 重 3–5）。
     * 实际条数由 `prompt-kit.selectSamplesByStrength()` 按作品仿写强度决定，本值只作段内硬上限；
     * 曾定 3 会让「重」档永远拿不满，FR-05 的段数断言无从观察。
     */
    maxCount: 5,
    /** 阶梯首值 5 对轻/中档是空转（条目不足即跳过），中档可观测到的仍是 3→2→1。 */
    trimCounts: [5, 3, 2, 1, 0],
  },
  /**
   * 灵感素材（S3-UI-02 / FR-20）：作者手工整理并打标签的片段。
   * 优先级低于作品档案（bible=1），且是内容段里最低的一档——预算吃紧时先裁它。
   */
  material: {
    kind: 'material',
    priority: 12,
    ratio: 0.03,
    minTokens: 0,
    cacheable: false,
    maxCount: 6,
    trimCounts: [6, 3, 1, 0],
  },
  output_reserve: {
    kind: 'output_reserve',
    priority: 13,
    ratio: 0.09,
    /**
     * 不再设下限。输出预留由「单章目标字数 → estimateOutputTokensForChars」算，
     * 且必须等于网关的 max_tokens；assembler 直接采用调用方给的值。
     * 旧的 5000 会把 4000 字章节的 2824 抬到 5000：多出的部分既不发也不算输出，
     * 只白压输入，还让清单出现「最小 5000 / 实际 2824」的自相矛盾。
     * 此字段现在只用于清单展示；没传预算时回落 targetTokens（按窗口缩放）。
     */
    minTokens: 0,
    cacheable: false,
    maxCount: null,
    trimCounts: [],
  },
  /**
   * 查资料简报（FR-24 / ADR-25）：**只参与大纲链装配，不进章节 §8.1 冻结预算表**。
   * 因此它不在 `SEGMENT_ORDER`/`TRIM_ORDER` 里，`scaleBudget` 与章节装配器都不会迭代到它，
   * 占比总和 100% 不变式（L-18）不受影响。这里的条目只为满足 `Record<ContextSegmentKind,…>`
   * 的穷尽性；大纲侧的 ≤1800 token 上限由 `RESEARCH_BRIEF_TOKEN_CAP` 在注入处单独强制。
   */
  research: {
    kind: 'research',
    priority: 14,
    ratio: 0,
    minTokens: 0,
    cacheable: false,
    maxCount: null,
    trimCounts: [],
  },
};

/** manifest/parts 的稳定顺序（优先级顺序，输出预留最后）。 */
export const SEGMENT_ORDER: readonly ContextSegmentKind[] = [
  'bible',
  'outline',
  'constraint',
  'previous_chapter',
  'future_plan',
  'threads',
  'summary',
  'recall',
  'reference',
  'prompt',
  'sample',
  'material',
  'output_reserve',
];

/**
 * 裁剪顺序（严格）：素材 → 参考书 → 样本 → 召回 → 线索 → 后续计划 → 摘要。
 *
 * ⚠️ 每级的 `trimCounts` **必须以 0 收尾**：阶梯按「条数」递减，若末值大于段内实际条数，
 * 这一步就是空转——段里有 2 条而阶梯从 3 起步时，它永远不会被裁。2026-10-28 的 24K 拥堵用例
 * 就是这么撞出 413 的（参考书 2 大块 + 召回 2 大块，谁都裁不掉）。0 = 整段让出，
 * 让「宁可少给参考书，也不裁设定」在条数很少时同样成立。
 */
export const TRIM_ORDER: readonly ContextSegmentKind[] = [
  'material',
  'reference',
  'sample',
  'recall',
  'threads',
  'future_plan',
  'summary',
];

/** 必需段（超限即失败，绝不静默截断；Pagekin A-01）。 */
export const REQUIRED_SEGMENT_KINDS: readonly ContextSegmentKind[] = [
  'bible',
  'outline',
  'constraint',
  'previous_chapter',
  'prompt',
];

export interface ScaledBudgetLine {
  readonly spec: BudgetSpec;
  readonly targetTokens: number;
  readonly minTokens: number;
}

/** 按窗口缩放到目标/最小保护值（128k 为基准）。 */
export function scaleBudget(modelWindow: number): readonly ScaledBudgetLine[] {
  if (!Number.isFinite(modelWindow) || modelWindow <= 0) {
    throw new Error(`模型窗口非法：${String(modelWindow)}`);
  }
  const usable = Math.floor(modelWindow * 0.8);
  const scale = usable / (REFERENCE_BASE_WINDOW * 0.8);
  return SEGMENT_ORDER.map((kind) => {
    const spec = BUDGET_SPECS[kind];
    return {
      spec,
      targetTokens: Math.floor(usable * spec.ratio),
      minTokens: Math.ceil(spec.minTokens * scale),
    };
  });
}
