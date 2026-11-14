/**
 * 文风修订自动闭环（P1-C C2：从 `chapter/runtime.ts` 搬出，依赖显式化、可单测）。
 *
 * 口径（2026-11-09 定，搬运时逐字保留）：
 * - 章级闭环：每章写完立即过质量门，重试以**上一轮产物为基**（收敛式），轮数上限 2；
 * - 复检通过且「改动很小」（≤8%）才自动采纳（mergeRevision 推进指针）；step 档只产待合并稿；
 * - 两道防线：
 *   1. 改动幅度停止线：整章重写允许 25%，窗口级只给 12%——局部润色改了四分之一正文
 *      说明它在借机重写全章，截停但保留待合并稿让作者看「它想改多离谱」；
 *   2. 高原期截停：`judgeConvergence` 判 plateau = 模型已到能力边界，不再烧钱。
 *
 * 依赖全部显式传入（revise / bodyOf / mergeRevision / events / scoreOf / warn），
 * 便于用假实现把「停止线、高原期、采纳条件」这三条硬约束逐条测到。
 */
'use strict';

import { judgeConvergence } from './style-trigger';

export interface AutoStyleReviseInput {
  readonly workId: string;
  readonly chapterId: string;
  readonly styleHints: readonly string[];
  readonly initialLevel: string;
  /** 修订前的风险分（D6 收敛判据 2 的基线）；无校准为 null。 */
  readonly initialScore?: number | null;
  /** D5：证据区间。给了就只改这些窗口，没给才整章改。 */
  readonly evidence: readonly { readonly start: number; readonly end: number; readonly suggestion?: string }[];
  readonly autoAdopt: boolean;
  readonly maxRounds?: number;
}

export interface AutoStyleReviseResult {
  readonly rounds: number;
  readonly adopted: boolean;
  readonly finalLevel: string;
  readonly pendingVersionId: string | null;
  readonly abortReason: string | null;
}

export interface AutoReviseDeps {
  /** 通常是 `runtime.reviseChapterStyle`；保持 Record 形状以与既有接口一致。 */
  readonly revise: (chapterId: string, request: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** 读某版本的正文（算改动幅度用）；读不到回落 null。 */
  readonly bodyOf: (versionId: string) => Promise<string | null>;
  readonly mergeRevision: (input: { chapterId: string; sourceVersionId: string; body: string }) => Promise<unknown>;
  readonly events: {
    readonly record: (input: {
      readonly name: string;
      readonly workId: string;
      readonly chapterId: string;
      readonly props: Record<string, unknown>;
    }) => Promise<unknown>;
  };
  /** 现算风险分（纯函数，毫秒级）；无校准或空文本返回 null。 */
  readonly scoreOf: (text: string) => number | null;
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
}

/** 修订器返回的松散形状（运行时接口本来就是 Record<string, unknown>）。 */
type ReviseOutcome = Record<string, unknown> | undefined;

function stringField(record: ReviseOutcome, key: string): string {
  const value = record?.[key];
  return typeof value === 'string' ? value : '';
}

export async function autoStyleRevise(
  input: AutoStyleReviseInput,
  deps: AutoReviseDeps,
): Promise<AutoStyleReviseResult> {
  // D6：L2 自动修订最多 2 轮（以前 3 轮，第 3 轮的边际收益几乎为零）
  const maxRounds = Math.min(Math.max(input.maxRounds ?? 2, 1), 2);
  let hints = [...input.styleHints];
  let lastPending: string | null = null;
  let lastLevel = input.initialLevel;
  let previousScore: number | null = input.initialScore ?? null;
  let previousZero: readonly string[] = [];
  let lastScoreDelta: number | null = null;
  for (let round = 1; round <= maxRounds; round += 1) {
    let revision: ReviseOutcome;
    try {
      revision = await deps.revise(input.chapterId, {
        mode: 'auto',
        styleHints: hints,
        // D5：把这一轮要处理的证据区间一起带上——只改命中的段落，
        // 不改的段落逐字保留（作者的笔触不该被整章重写磨掉）
        ...(input.evidence.length === 0 ? {} : { evidence: input.evidence }),
        ...(lastPending !== null ? { sourceVersionId: lastPending } : {}),
      });
    } catch (error: unknown) {
      // 与 runtime.errorCodeOf 同语义：非 ApiError 的兜底码一致，保证事件里 code 口径不变
      const rawCode = (error as { code?: unknown } | null)?.code;
      const code = typeof rawCode === 'string' && rawCode !== '' ? rawCode : 'E_TASK_UNIT_FAILED';
      await deps.events
        .record({
          name: 'style_auto_revise_stopped',
          workId: input.workId,
          chapterId: input.chapterId,
          props: { round, code },
        })
        .catch(() => undefined);
      return {
        rounds: Math.max(round - 1, 0),
        adopted: false,
        finalLevel: lastLevel,
        pendingVersionId: lastPending,
        abortReason: code,
      };
    }
    const pendingIdRaw = revision?.['pendingVersionId'];
    if (typeof pendingIdRaw === 'string') lastPending = pendingIdRaw;
    const revisedText = stringField(revision, 'revisedText');
    const sourceVersionId = stringField(revision, 'sourceVersionId');
    const styleBlock = (revision?.['style'] ?? null) as
      | {
          gate?: { level?: unknown; reasons?: unknown; skipped?: unknown };
          zeroPhrasesAfter?: unknown;
        }
      | null;
    // 改动幅度停止线：修订后的正文长度与源版本差 >25% = 在重写而不是在润色
    const sourceBody = sourceVersionId === '' ? null : await deps.bodyOf(sourceVersionId);
    const deltaRatio =
      lastPending !== null && sourceBody !== null && sourceBody.length > 0
        ? Math.abs(revisedText.length - sourceBody.length) / sourceBody.length
        : null;
    /**
     * 改动幅度停止线：整章重写允许 25%（本来就是重写），窗口级只给 12%——
     * 局部润色把正文改了四分之一，说明它没在改那几段，而是在借机重写全章。
     */
    const maxDelta = revision?.['pattern'] === 'windowed' ? 0.12 : 0.25;
    if (deltaRatio !== null && deltaRatio > maxDelta) {
      await deps.events
        .record({
          name: 'style_revise_overchanged',
          workId: input.workId,
          chapterId: input.chapterId,
          props: { round, deltaPercent: Math.round(deltaRatio * 100), pattern: revision?.['pattern'] ?? 'full' },
        })
        .catch(() => undefined);
      // pending 稿已落库：帧里保留引用，让作者能看到「它想改多离谱」
      return {
        rounds: round - 1,
        adopted: false,
        finalLevel: lastLevel,
        pendingVersionId: lastPending,
        abortReason: 'overchanged',
      };
    }
    const afterGate = styleBlock?.gate;
    if (afterGate === null || afterGate === undefined || typeof afterGate.level !== 'string') {
      return { rounds: round, adopted: false, finalLevel: lastLevel, pendingVersionId: lastPending, abortReason: 'no_gate' };
    }
    lastLevel = afterGate.level;
    /**
     * D6 收敛判据（三条同时满足）：门禁 clear、风险分不高于修订前、没有新引入的 zero 套话。
     * 分数在这里现算（纯函数，毫秒级），不为此多落一次库。
     */
    const riskNow = revisedText.trim() === '' ? null : deps.scoreOf(revisedText);
    const zeroNow = Array.isArray(styleBlock?.['zeroPhrasesAfter'])
      ? (styleBlock['zeroPhrasesAfter'] as readonly string[])
      : [];
    const convergence = judgeConvergence({
      gateLevel: afterGate.level === 'warn' ? 'warn' : afterGate.level === 'clear' ? 'clear' : 'high',
      gateSkipped: afterGate.skipped === true,
      score: riskNow,
      previousScore,
      zeroPhrases: zeroNow,
      previousZeroPhrases: previousZero,
      lastScoreDelta,
    });
    if (convergence.converged) {
      // 自动采纳只在「改动很小」时发生（≤8%）：超过就说明不止在润色，交作者看
      const smallEdit = deltaRatio !== null && deltaRatio <= 0.08;
      if (input.autoAdopt && lastPending !== null && smallEdit) {
        try {
          // mergeRevision 的 sourceVersionId = 待合并修订稿版本自身（state='pending'）
          await deps.mergeRevision({
            chapterId: input.chapterId,
            sourceVersionId: lastPending,
            body: revisedText,
          });
          await deps.events
            .record({
              name: 'style_auto_adopted',
              workId: input.workId,
              chapterId: input.chapterId,
              props: { round, level: afterGate.level, maxRounds, deltaPercent: Math.round((deltaRatio ?? 0) * 100) },
            })
            .catch(() => undefined);
          return { rounds: round, adopted: true, finalLevel: afterGate.level, pendingVersionId: lastPending, abortReason: null };
        } catch (error: unknown) {
          deps.warn('文风修订自动采纳失败（保留待合并稿交人工）', {
            chapterId: input.chapterId,
            err: error instanceof Error ? error.message : String(error),
          });
          return { rounds: round, adopted: false, finalLevel: afterGate.level, pendingVersionId: lastPending, abortReason: 'merge_failed' };
        }
      }
      return {
        rounds: round,
        adopted: false,
        finalLevel: afterGate.level,
        pendingVersionId: lastPending,
        abortReason: null,
      };
    }
    if (convergence.plateau) {
      await deps.events
        .record({
          name: 'style_revise_plateau',
          workId: input.workId,
          chapterId: input.chapterId,
          props: { round, reason: convergence.reason, lastScoreDelta },
        })
        .catch(() => undefined);
      return { rounds: round, adopted: false, finalLevel: lastLevel, pendingVersionId: lastPending, abortReason: 'plateau' };
    }
    // 先算差值再更新基线：顺序反了差值永远是 0，高原期判据就废了
    lastScoreDelta =
      riskNow === null || previousScore === null ? null : Math.round((riskNow - previousScore) * 100) / 100;
    previousScore = riskNow ?? previousScore;
    previousZero = zeroNow;
    const reasons = Array.isArray(afterGate.reasons) ? (afterGate.reasons as readonly string[]) : [];
    hints = [
      ...input.styleHints,
      `上一轮修订后仍未收敛（第 ${String(round)} 轮，${convergence.reason}）：${reasons.join('；')}`,
    ];
  }
  await deps.events
    .record({
      name: 'style_auto_revise_exhausted',
      workId: input.workId,
      chapterId: input.chapterId,
      props: { rounds: maxRounds, lastLevel },
    })
    .catch(() => undefined);
  return { rounds: maxRounds, adopted: false, finalLevel: lastLevel, pendingVersionId: lastPending, abortReason: 'exhausted' };
}
