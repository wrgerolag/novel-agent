/**
 * 批量串行生成的纯规则单测（PRD FR-06.8）。
 *
 * 「暂停=当前章写完后生效、取消=阻止下一章开始」这句最容易写错，
 * 所以停手判据必须在这里被钉死，而不是等真库跑批时靠人盯着看。
 */
import { describe, expect, it } from 'vitest';

import { BATCH_CHAPTER_MAX } from '@novel/shared-types';
import {
  batchStopFor,
  missingOutlineChapters,
  planBatchChapters,
  remainingBatchChapterNos,
} from './batch-chapters';

describe('planBatchChapters', () => {
  it('去重升序后接受连续章号', () => {
    expect(planBatchChapters({ chapterNos: [4, 2, 3, 2, 1] })).toEqual({
      ok: true,
      chapterNos: [1, 2, 3, 4],
    });
  });

  it('断档且未给正文名单：拒绝并点名没正文的章', () => {
    const plan = planBatchChapters({ chapterNos: [5, 6, 8] });
    expect(plan.ok).toBe(false);
    expect(plan.ok === false ? plan.reason : '').toContain('第 7 章还没有正文');
  });

  it('断档处的章已有正文：放行（全书批量天然绕过已定稿章）', () => {
    expect(planBatchChapters({ chapterNos: [5, 6, 8], textedChapterNos: [7] })).toEqual({
      ok: true,
      chapterNos: [5, 6, 8],
    });
  });

  it('断档多章时只点名真正没正文的那些', () => {
    const plan = planBatchChapters({ chapterNos: [1, 5], textedChapterNos: [3] });
    expect(plan.ok).toBe(false);
    expect(plan.ok === false ? plan.reason : '').toContain('第 2、4 章还没有正文');
  });

  it('超过上限直接拒绝并报出实际选了几个（上限对齐 L2 的 600 章规模）', () => {
    const plan = planBatchChapters({ chapterNos: Array.from({ length: BATCH_CHAPTER_MAX + 1 }, (_, index) => index + 1) });
    expect(plan.ok).toBe(false);
    expect(plan.ok === false ? plan.reason : '').toContain(`一次最多 ${String(BATCH_CHAPTER_MAX)} 章`);
    expect(plan.ok === false ? plan.reason : '').toContain(`当前选了 ${String(BATCH_CHAPTER_MAX + 1)} 章`);
  });

  it('上限内的全书规模接受（600 章）', () => {
    const plan = planBatchChapters({
      chapterNos: Array.from({ length: BATCH_CHAPTER_MAX }, (_, index) => index + 1),
    });
    expect(plan.ok).toBe(true);
    expect(plan.ok === true ? plan.chapterNos.length : 0).toBe(BATCH_CHAPTER_MAX);
  });

  it('忽略非正整数，全为垃圾输入时报没选中', () => {
    expect(planBatchChapters({ chapterNos: [0, -3, 2.5, Number.NaN] })).toEqual({
      ok: false,
      reason: '没有选中任何章节',
    });
  });

  it('点名还不存在的章号，并提示先按章纲补齐', () => {
    const plan = planBatchChapters({ chapterNos: [1, 2, 3], knownChapterNos: [1, 3] });
    expect(plan.ok).toBe(false);
    expect(plan.ok === false ? plan.reason : '').toContain('第 2 章还不存在');
    expect(plan.ok === false ? plan.reason : '').toContain('先按章纲补齐章节');
  });

  it('缺章优先于「没有正文」：断档同时存在时先报补齐', () => {
    // 用户现场：章纲 185 章、树里只落了部分，勾到的第 121 章本身没建行。
    // 断档（116–120 无正文）也命中，但正确话术是「第 121 章还不存在，先补齐」。
    const plan = planBatchChapters({
      chapterNos: [115, 121],
      knownChapterNos: [115],
      textedChapterNos: [],
    });
    expect(plan.ok).toBe(false);
    expect(plan.ok === false ? plan.reason : '').toContain('第 121 章还不存在');
    expect(plan.ok === false ? plan.reason : '').not.toContain('116');
  });
});

describe('remainingBatchChapterNos（续跑）', () => {
  it('跳过已有正文的章：只续跑没写完的', () => {
    expect(
      remainingBatchChapterNos({ plannedChapterNos: [1, 2, 3, 4], textedChapterNos: [1, 4] }),
    ).toEqual([2, 3]);
  });

  it('去重、排序、忽略非法章号', () => {
    expect(
      remainingBatchChapterNos({
        plannedChapterNos: [3, 1, 3, 0, -2, 2.5, 2],
        textedChapterNos: [],
      }),
    ).toEqual([1, 2, 3]);
  });

  it('全部已有正文 → 空（调用方据此拒绝续跑，不空烧任务）', () => {
    expect(remainingBatchChapterNos({ plannedChapterNos: [1, 2], textedChapterNos: [1, 2] })).toEqual([]);
  });
});

describe('missingOutlineChapters', () => {
  it('点名缺章纲的章号（PRD 验收：批量 5–10 章但第 8 章缺章纲要拒绝）', () => {
    expect(missingOutlineChapters([5, 6, 7, 8, 9, 10], [5, 6, 7, 9, 10])).toEqual([8]);
  });

  it('章纲齐全时返回空', () => {
    expect(missingOutlineChapters([1, 2], [1, 2, 3])).toEqual([]);
  });
});

describe('batchStopFor', () => {
  it('任务还在跑且没请求暂停时继续下一章', () => {
    expect(batchStopFor({ status: 'running', pauseRequested: false })).toBe('continue');
    expect(batchStopFor({ status: 'queued', pauseRequested: false })).toBe('continue');
  });

  it('当前章写完后 pause_requested 才生效：这是 PRD 的暂停语义', () => {
    // controlTask('pause') 对 running 任务只置 pause_requested，状态仍是 running。
    expect(batchStopFor({ status: 'running', pauseRequested: true })).toBe('pause');
  });

  it('失败或被置 paused 都停手，不继续烧下一章', () => {
    expect(batchStopFor({ status: 'paused', pauseRequested: false })).toBe('pause');
    expect(batchStopFor({ status: 'failed', pauseRequested: false })).toBe('pause');
  });

  it('取消阻止下一章开始', () => {
    expect(batchStopFor({ status: 'cancelled', pauseRequested: false })).toBe('cancel');
    expect(batchStopFor({ status: 'cancelled', pauseRequested: true })).toBe('cancel');
  });

  it('任务状态读不到时按停手处理：宁可不发起调用，也不对着未知状态花钱', () => {
    expect(batchStopFor(null)).toBe('cancel');
  });
});
