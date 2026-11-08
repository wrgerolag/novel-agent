/**
 * 批量串行生成的纯规则（PRD FR-06.8）。
 *
 * 不读库、不调模型：章号归一、连续性、暂停判据都放这里——
 * 「暂停=当前章写完后生效、取消=阻止下一章开始」是最容易写错的一句，必须能被单测钉住。
 */
'use strict';

// 批量上下限与单次裁决上限都在 shared-types：界面与服务端共用同一个数，
// 历史上「界面写着 10、服务端已改数」这种改一边漏一边的坑都出在这里。
import { BATCH_CHAPTER_MAX, BATCH_CHAPTER_MIN } from '@novel/shared-types';

export type BatchChapterPlan =
  | { readonly ok: true; readonly chapterNos: readonly number[] }
  | { readonly ok: false; readonly reason: string };

/**
 * 勾选的章号归一：去重升序、限 1–600 章、连续或断档处每章都有正文。
 *
 * 「连续」的本意是安全：上下文组装要「上一章全文」，跳章会让第 7 章拿着第 5 章的结尾写。
 * 但全书批量（FR-06.8 扩展）天然不连续——已定稿的章不需要重写，选中的章会绕过它们。
 * 断档真正危险的只有一种：断档处的章**没有正文**（planned/失败且从未写过），
 * 这种断档仍然拒绝；断档章已有正文（adopted/draft 都算）就放行。
 */
export function planBatchChapters(input: {
  readonly chapterNos: readonly number[];
  readonly knownChapterNos?: readonly number[];
  /** 断档放行名单：这些章号已有正文（adopted/draft/review 都算），跳过它们是安全的。 */
  readonly textedChapterNos?: readonly number[];
}): BatchChapterPlan {
  const nos = [...new Set(input.chapterNos.filter((no) => Number.isInteger(no) && no >= 1))].sort(
    (a, b) => a - b,
  );
  if (nos.length === 0) return { ok: false, reason: '没有选中任何章节' };
  if (nos.length < BATCH_CHAPTER_MIN) return { ok: false, reason: '至少选 1 章' };
  if (nos.length > BATCH_CHAPTER_MAX) {
    return { ok: false, reason: `一次最多 ${String(BATCH_CHAPTER_MAX)} 章（当前选了 ${String(nos.length)} 章）` };
  }
  // 章行不存在比断档更根本：先点名「哪几章还没建」，作者才知道要按章纲补齐。
  // 以前这条检查在断档之后，缺章会被报成「还没有正文」，看着像数据坏了。
  if (input.knownChapterNos !== undefined) {
    const known = new Set(input.knownChapterNos);
    const missing = nos.filter((no) => !known.has(no));
    if (missing.length > 0) {
      return { ok: false, reason: `第 ${missing.map(String).join('、')} 章还不存在，先按章纲补齐章节` };
    }
  }
  const texted = input.textedChapterNos === undefined ? null : new Set(input.textedChapterNos);
  for (let index = 1; index < nos.length; index += 1) {
    const previous = nos[index - 1] as number;
    const current = nos[index] as number;
    if (current === previous + 1) continue;
    // 断档：之间的每一章都必须有正文，否则本章会拿着更早章的结尾写。
    const missing: number[] = [];
    for (let no = previous + 1; no < current; no += 1) {
      if (texted === null || !texted.has(no)) missing.push(no);
    }
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `第 ${missing.map(String).join('、')} 章还没有正文，不能跳过它往下写（下一章会拿着错章的结尾）`,
      };
    }
  }
  return { ok: true, chapterNos: nos };
}

/** 缺章纲的章号（PRD 验收：批量 5–10 章但第 8 章缺章纲 → 拒绝并点名要补哪章）。 */
export function missingOutlineChapters(
  chapterNos: readonly number[],
  outlineChapterNos: readonly number[],
): readonly number[] {
  const has = new Set(outlineChapterNos);
  return chapterNos.filter((no) => !has.has(no));
}

export type BatchStopSignal = 'continue' | 'pause' | 'cancel';

/**
 * 每章开始前的停手判据。
 *
 * `pause_requested` 为真表示作者在当前章跑着的时候点了暂停：任务状态仍是 running
 * （见 `controlTask('pause')`），所以必须单独看这个字段，否则暂停会被静默吞掉。
 * 任务记录读不到也按停手处理——宁可不发起模型调用，也不要对着未知状态继续花钱。
 */
export function batchStopFor(
  task: { readonly status: string; readonly pauseRequested: boolean } | null,
): BatchStopSignal {
  if (task === null) return 'cancel';
  if (task.status === 'cancelled') return 'cancel';
  // failed 也停手：任务已判失败却继续发起下一章，等于对着坏掉的路由一直烧钱。
  if (task.status === 'paused' || task.status === 'failed' || task.pauseRequested) return 'pause';
  return 'continue';
}

/**
 * 续跑一个暂停/失败的批量任务时，真正还要写的章号：原任务章号 − **已有正文**的章。
 *
 * 为什么不是照搬原任务的全部章号：暂停时未开始的章已退回 `planned`（无正文），
 * 而已写完的章有正文——把它们再发一遍等于重写作者已验收的内容。
 * 为什么不用 task_steps 的 pending/failed 推断：暂停路径会重置 steps，
 * 状态机细节容易随实现漂移；「有没有正文」是用户可见的事实，依据最稳。
 */
export function remainingBatchChapterNos(input: {
  readonly plannedChapterNos: readonly number[];
  readonly textedChapterNos: readonly number[];
}): readonly number[] {
  const texted = new Set(input.textedChapterNos.filter((no) => Number.isInteger(no)));
  return [...new Set(input.plannedChapterNos.filter((no) => Number.isInteger(no) && no >= 1))]
    .filter((no) => !texted.has(no))
    .sort((a, b) => a - b);
}
