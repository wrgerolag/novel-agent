/**
 * 文风修订的三级触发与收敛判据（D6）。
 *
 * 问题：以前的触发线是「门禁非 clear 或 band∈{high,very_high}」——一句元叙述、
 * 破折号多了一点，就整章重写；收敛只看「复检不是 high」，风险分不参与；
 * 连续两轮命中集合完全相同才算高原期，一次措辞变化就把分母重置了。
 *
 * 这里把它拆成两级决策，**纯函数**，好离线断言：
 * - `styleTriggerLevel` 决定「这一轮到底要不要调模型」；
 * - `judgeConvergence` 决定「改到什么程度算改完」。
 *
 * 命名纪律：用 L0–L3 表示处置级别，不用「风险等级」——它不是 AI 概率。
 */
'use strict';

import type { AiStyleBand } from '@novel/ai-engine';

export type StyleTriggerLevel = 'L0' | 'L1' | 'L2' | 'L3';

export interface StyleTriggerInput {
  /** 词表门禁级别（`evaluateStyleGates` 的产出）。 */
  readonly gateLevel: 'clear' | 'warn' | 'high';
  /** 门禁因文本过短跳过时为 true：跳过不等于「没问题」，但更不能当触发依据。 */
  readonly gateSkipped: boolean;
  /** 文风风险档位；没校准时为 null。 */
  readonly band: AiStyleBand | null;
  /** 证据条数：没有可指的片段时，模型也不知道该改哪里。 */
  readonly evidenceCount: number;
  /** 作者是否关掉了自动修订（关掉时最高只到 L1）。 */
  readonly autoReviseOn: boolean;
}

export interface StyleTriggerDecision {
  readonly level: StyleTriggerLevel;
  /** 给作者/日志看的一句话，说明为什么是这一级。 */
  readonly reason: string;
  /** 是否要调模型走修订。 */
  readonly revise: boolean;
  /** 是否自动采纳（只有 L2 且改动很小时才可能）。 */
  readonly autoAdoptEligible: boolean;
}

/**
 * 触发分级（对应文档 §D6 的表）：
 *
 * | 级别 | 条件 | 动作 |
 * |---|---|---|
 * | L0 | 门禁 clear 且 band 低/观望 | 只记录指标 |
 * | L1 | 门禁 warn 或 band=watch | 产出 hint，不调模型 |
 * | L2 | 门禁 high 或 band=very_high 且有证据 | 修订（≤2 轮） |
 *
 * L3 不由这里判定：它表示「自动路径已用尽」（改动过大/高原期/轮数耗尽），
 * 只能由收敛判据产出。
 */
export function styleTriggerLevel(input: StyleTriggerInput): StyleTriggerDecision {
  const highGate = !input.gateSkipped && input.gateLevel === 'high';
  const warnGate = !input.gateSkipped && input.gateLevel === 'warn';
  const veryHighBand = input.band === 'very_high';
  const highBand = input.band === 'high';
  const watchBand = input.band === 'watch';

  if (highGate || veryHighBand) {
    if (input.evidenceCount === 0) {
      return {
        level: 'L1',
        reason: highGate ? '门禁 high 但无可指片段，只出提示' : '风险 very_high 但无可指片段，只出提示',
        revise: false,
        autoAdoptEligible: false,
      };
    }
    if (!input.autoReviseOn) {
      return {
        level: 'L1',
        reason: '命中自动修订条件，但作者已关闭自动修订',
        revise: false,
        autoAdoptEligible: false,
      };
    }
    return {
      level: 'L2',
      reason: highGate ? '词表门禁 high' : '风险档 very_high',
      revise: true,
      autoAdoptEligible: true,
    };
  }

  if (warnGate || highBand || watchBand) {
    return {
      level: 'L1',
      reason: warnGate ? '门禁 warn：出提示不调模型' : '风险档需要关注：出提示不调模型',
      revise: false,
      autoAdoptEligible: false,
    };
  }

  return { level: 'L0', reason: '门禁 clear 且风险低', revise: false, autoAdoptEligible: false };
}

export interface ConvergenceInput {
  /** 复检后的门禁级别。 */
  readonly gateLevel: 'clear' | 'warn' | 'high';
  /** 门禁是否因文本过短跳过；跳过时不能用它判定收敛。 */
  readonly gateSkipped: boolean;
  /** 复检后的风险分；无校准时为 null。 */
  readonly score: number | null;
  /** 修订前的风险分；无校准时为 null。 */
  readonly previousScore: number | null;
  /** 复检后的 zero 命中短语集合。 */
  readonly zeroPhrases: readonly string[];
  /** 修订前的 zero 命中短语集合。 */
  readonly previousZeroPhrases: readonly string[];
  /** 上一轮相对上上轮的分数变化（用于高原期判定）；第一轮为 null。 */
  readonly lastScoreDelta?: number | null;
}

export interface ConvergenceDecision {
  readonly converged: boolean;
  /** 高原期：分数几乎不动，再改也是白烧预算。 */
  readonly plateau: boolean;
  /** 给日志/事件用的判据摘要。 */
  readonly reason: string;
}

/** 高原期：单轮分数下降不足这个值（分），说明修订已经到模型能力边界。 */
export const PLATEAU_SCORE_DROP = 2;

/**
 * 收敛判据（三条同时满足才算改完）：
 * 1. 复检门禁 `clear`（跳过的门禁不算通过）；
 * 2. 风险分不高于修订前——**无校准时跳过此条**，不能拿 null 当「变好了」；
 * 3. 没有**新引入**的 zero 命中（比集合差，不比计数：删两个、加两个不该算进步）。
 */
export function judgeConvergence(input: ConvergenceInput): ConvergenceDecision {
  const gateClear = !input.gateSkipped && input.gateLevel === 'clear';
  const scoreOk =
    input.score === null || input.previousScore === null ? true : input.score <= input.previousScore;
  const previous = new Set(input.previousZeroPhrases);
  const introduced = input.zeroPhrases.filter((phrase) => !previous.has(phrase));
  const noNewZero = introduced.length === 0;
  const converged = gateClear && scoreOk && noNewZero;

  if (converged) return { converged: true, plateau: false, reason: '门禁 clear、分数未升高、未引入新套话' };

  const persistent = input.gateLevel === 'high' || input.gateSkipped;
  const delta = input.lastScoreDelta ?? null;
  const plateau =
    persistent && delta !== null && delta > -PLATEAU_SCORE_DROP && delta <= 0;

  const reasons: string[] = [];
  if (!gateClear) reasons.push(`门禁仍为 ${input.gateSkipped ? 'skipped' : input.gateLevel}`);
  if (!scoreOk) reasons.push(`风险分 ${String(input.score)} > 修订前 ${String(input.previousScore)}`);
  if (!noNewZero) reasons.push(`新引入套话：${introduced.slice(0, 3).join('、')}`);
  return { converged: false, plateau, reason: reasons.join('；') };
}
