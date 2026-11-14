/**
 * 提示词层定义（架构 §8.2 v1.5）。
 *
 * 层编号仍是 L1–L7，但**装配顺序不是 L1→L7**：
 * 稳定前缀（L1 系统提示 → L2 风格档案 → L5 负面清单 → 世界观摘要）必须在最前，
 * 动态后缀（L3 样本 → L4 任务模板 → L6 检测 → L7 评测）在后。
 * 这样 DeepSeek 的完整前缀缓存才能命中；L5 前移是缓存原因，不改变语义优先级。
 */
'use strict';

export type PromptLayer = 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7';

/** 层编号枚举（不是装配顺序；装配顺序见 DEFAULT_PROMPT_ORDER）。 */
export const PROMPT_LAYERS: readonly PromptLayer[] = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'];

/** 世界观摘要不是 L1–L7 之一，但属于稳定前缀（`W` 语义，key 固定为 worldview）。 */
export type PromptSegmentKey = PromptLayer | 'worldview';

export const STABLE_PROMPT_LAYERS: readonly PromptSegmentKey[] = ['L1', 'L2', 'L5', 'worldview'];
export const DYNAMIC_PROMPT_LAYERS: readonly PromptSegmentKey[] = ['L3', 'L4', 'L6', 'L7'];

/**
 * 已退出默认装配的层（S-06）。
 *
 * L3 是「样本层」，但样本早已搬到**上下文**里按 `sample` 段（BUDGET_SPECS.sample）装配：
 * 样本要按章召回、要带来源、要参与裁剪，而提示词层只能整段塞进去。结果就是 `chapter_draft`
 * 从来不传 L3——层留着、槽位留着，但永远空转，还让人误以为「样本有两个入口」。
 *
 * 保留 key 是为了兼容历史版本行（`prompt_versions` 里有 L3 记录）与 A/B 实验：
 * 真要对比「L3 塞进提示词」的老做法，显式传 `order` 即可，默认路径不再给它槽位。
 */
export const RETIRED_PROMPT_LAYERS: readonly PromptSegmentKey[] = ['L3'];

/** 默认装配顺序：稳定前缀在前，动态后缀在后（L3 已退出，见 RETIRED_PROMPT_LAYERS）。 */
export const DEFAULT_PROMPT_ORDER: readonly PromptSegmentKey[] = [
  'L1',
  'L2',
  'L5',
  'worldview',
  'L4',
  'L6',
  'L7',
];

export function isStableSegment(key: PromptSegmentKey): boolean {
  return STABLE_PROMPT_LAYERS.includes(key);
}

export function isDynamicSegment(key: PromptSegmentKey): boolean {
  return DYNAMIC_PROMPT_LAYERS.includes(key);
}

export function isPromptSegmentKey(value: string): value is PromptSegmentKey {
  return (
    value === 'worldview' ||
    (['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'] as readonly string[]).includes(value)
  );
}
