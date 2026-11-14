/**
 * 每作品文风基线（D2）的服务端胶水：把「库里的章」变成「可用的分位」。
 *
 * 这里只做三件纯事：
 * 1. 按污染防护口径挑样本（`origin=ai` 不进，`mixed` 只看人改占比）；
 * 2. 把存储层的 `WorkStyleBaselineRecord` 验成 ai-engine 的 `AiStyleWorkBaseline`
 *    （两边的字面量类型不同，直接 cast 等于把脏数据放进检测链）；
 * 3. 统计「用了哪些来源的章」，供界面回答「这份基线是用什么建的」。
 *
 * 真正的算分位在 `@novel/ai-engine` 的 `buildWorkBaseline`，这里不重复实现。
 */
'use strict';

import {
  AI_STYLE_BAND_VERSION,
  type AiStyleSample,
  type AiStyleWorkBaseline,
} from '@novel/ai-engine';
import type { StyleBaselineSampleRecord, WorkStyleBaselineRecord } from '@novel/storage';

/** 建基线所需的最少章数（与 ai-engine 的 `WORK_BASELINE_MIN_SAMPLES` 同值）。 */
export const STYLE_BASELINE_MIN_CHAPTERS = 20;

/** 单章低于这个字数不参与基线：几百字的残稿会把分位拉偏。 */
export const STYLE_BASELINE_MIN_BODY_CHARS = 200;

export interface StyleBaselinePlan {
  readonly samples: readonly AiStyleSample[];
  /** 各来源参与建基线的章数（human/import/mixed）。 */
  readonly sources: Readonly<Record<string, number>>;
  /** 被污染防护或长度门槛挡掉的章数。 */
  readonly skipped: number;
}

/**
 * 按污染防护口径挑样本。
 *
 * 为什么要在这里再过滤一遍（SQL 已经过滤过）：这条规则决定「基线像不像作者」，
 * 一旦有人改了 SQL 而没改这里，界面上的来源统计与真实样本会悄悄分叉。
 * 两处都拦一次，语义在代码里是显式的。
 */
export function planStyleBaselineSamples(
  records: readonly StyleBaselineSampleRecord[],
): StyleBaselinePlan {
  const samples: AiStyleSample[] = [];
  const sources: Record<string, number> = {};
  let skipped = 0;
  for (const record of records) {
    const body = record.body.trim();
    const contaminated =
      record.origin === 'ai' || (record.origin === 'mixed' && (record.humanEditRatio ?? 0) < 0.3);
    if (contaminated || body.length < STYLE_BASELINE_MIN_BODY_CHARS) {
      skipped += 1;
      continue;
    }
    samples.push({
      id: record.versionId,
      label: 'human',
      workId: '',
      text: record.body,
    });
    sources[record.origin] = (sources[record.origin] ?? 0) + 1;
  }
  return { samples, sources, skipped };
}

/**
 * 存储层记录 → ai-engine 基线。
 *
 * 校验失败一律返回 null（当作「没建过」），而不是 throw：这是一份缓存，
 * 缓存坏了只该让 voiceDrift 退回全局口径，不该让整次文风检测失败。
 */
export function toAiStyleWorkBaseline(
  record: WorkStyleBaselineRecord | null | undefined,
): AiStyleWorkBaseline | null {
  if (record === null || record === undefined) return null;
  if (record.version !== AI_STYLE_BAND_VERSION) return null;
  if (record.method !== 'percentile-band-v1') return null;
  if (!Number.isFinite(record.sampleCount) || record.sampleCount <= 0) return null;
  if (typeof record.builtAt !== 'string' || record.builtAt === '') return null;
  const quantiles = record.featureQuantiles;
  if (typeof quantiles !== 'object' || quantiles === null) return null;
  for (const value of Object.values(quantiles)) {
    if (!Array.isArray(value) || value.some((item) => !Number.isFinite(item))) return null;
  }
  // 逐字段搬而不是 cast：storage 的 method 是 string，ai-engine 的是字面量，
  // 一个 cast 就能让「method 被改成别的算法」的记录混过去，分位数口径就无声地错了
  return {
    version: AI_STYLE_BAND_VERSION,
    method: 'percentile-band-v1',
    workId: record.workId,
    corpusHash: record.corpusHash,
    sampleCount: record.sampleCount,
    builtAt: record.builtAt,
    featureQuantiles: quantiles,
    ...(record.sources === undefined ? {} : { sources: record.sources }),
  };
}
