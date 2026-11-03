/**
 * 本机 GGUF 的质量与审查状态评估。
 *
 * 这不是“模型排行榜”的绝对真理，而是本机选型用的确定性排序：
 * 已知基座按 2026-10-27/28 的真机实测与文档结论给分；未知模型按参数规模粗排。
 * 排序规则放在纯函数里，UI 只消费结果，避免在页面里散落 if 分支。
 */
'use strict';

export type ModelCensorship = 'censored' | 'uncensored' | 'unknown';

export interface LocalModelAssessment {
  readonly qualityScore: number;
  readonly qualityLabel: string;
  readonly qualityNote: string;
  readonly censorship: ModelCensorship;
  readonly compatible: boolean;
  readonly compatibilityNote: string;
}

interface Preset {
  readonly pattern: RegExp;
  readonly score: number;
  readonly note: string;
  /** 已知在当前 llama.cpp/Vulkan 组合上不可用的模型。 */
  readonly compatible?: boolean;
  readonly compatibilityNote?: string;
}

/**
 * 已知基座的质量档。顺序不是参数排序：
 * 35B-A3B 在本机实测的文风三项最贴原作；27B dense 更慢且对话占比明显偏低。
 */
const PRESETS: readonly Preset[] = [
  {
    pattern: /qwen3[._-]?6[._-]?35b[._-]?a3b/iu,
    score: 95,
    note: '2026-10-28 本机实测文风最贴原作，约 4.3 分钟/章',
  },
  {
    pattern: /qwen3[._-]?8[._-]?27b/iu,
    score: 90,
    note: '本机实测约 21 分钟/章；文风三项低于 35B-A3B',
  },
  {
    pattern: /glm[._-]?4[._-]?7[._-]?flash/iu,
    score: 88,
    note: '30B-A3B；本机纯 CPU 过慢，且 llama.cpp b11932 Vulkan 启动崩溃',
    compatible: false,
    compatibilityNote: '当前 llama.cpp + Vulkan 实测启动崩溃；纯 CPU 单章过慢，暂不可用',
  },
  {
    pattern: /qwen3[._-]?5[._-]?9b/iu,
    score: 72,
    note: '9B 轻量档，适合快速草稿或内存紧张时',
  },
];

const UNCENSORED_PATTERN =
  /(abliterated|uncensored|uncensor|heretic|decensored|refusal[-_ ]?free)/iu;
const KNOWN_FAMILY_PATTERN = /(qwen|glm|deepseek|llama|mistral|gemma|yi|internlm)/iu;

function labelFor(score: number): string {
  if (score >= 95) return '旗舰';
  if (score >= 85) return '高质量';
  if (score >= 70) return '均衡';
  return '轻量';
}

function paramScore(fileName: string): { score: number; note: string } {
  const match = /(\d+(?:\.\d+)?)\s*b/iu.exec(fileName);
  if (match === null) {
    return { score: 50, note: '未识别参数规模；默认按轻量档排序，以实测为准' };
  }
  const params = Number(match[1]);
  const score = Math.min(85, Math.max(45, Math.round(40 + params * 1.6)));
  return {
    score,
    note: `未知基座，按约 ${String(params)}B 参数规模粗排；质量以实际试写为准`,
  };
}

/** 文件名 → 质量分、等级、审查状态、运行时兼容性。 */
export function assessLocalModel(fileName: string): LocalModelAssessment {
  const preset = PRESETS.find((item) => item.pattern.test(fileName));
  const fallback = preset === undefined ? paramScore(fileName) : null;
  const qualityScore = preset?.score ?? fallback?.score ?? 50;
  const censorship: ModelCensorship = UNCENSORED_PATTERN.test(fileName)
    ? 'uncensored'
    : KNOWN_FAMILY_PATTERN.test(fileName)
      ? 'censored'
      : 'unknown';
  const baseNote = preset?.note ?? fallback?.note ?? '未识别模型；以实际试写为准';
  return {
    qualityScore,
    qualityLabel: labelFor(qualityScore),
    qualityNote:
      censorship === 'uncensored' && preset !== undefined
        ? `${baseNote}；abliterated/无审查变体按同基座档估算，实际以试写为准`
        : baseNote,
    censorship,
    compatible: preset?.compatible ?? true,
    compatibilityNote:
      preset?.compatibilityNote
      ?? (preset === undefined ? '未实测运行时兼容性' : ''),
  };
}

/** 本机下拉排序：质量分降序；同分无审查优先；同状态可用项优先；最后按名称。 */
export function compareLocalModels(
  a: { readonly qualityScore: number; readonly censorship: ModelCensorship; readonly compatible: boolean; readonly displayName: string },
  b: { readonly qualityScore: number; readonly censorship: ModelCensorship; readonly compatible: boolean; readonly displayName: string },
): number {
  if (a.qualityScore !== b.qualityScore) return b.qualityScore - a.qualityScore;
  const rank = (value: ModelCensorship): number =>
    value === 'uncensored' ? 2 : value === 'censored' ? 1 : 0;
  if (rank(a.censorship) !== rank(b.censorship)) return rank(b.censorship) - rank(a.censorship);
  if (a.compatible !== b.compatible) return a.compatible ? -1 : 1;
  return a.displayName.localeCompare(b.displayName);
}
