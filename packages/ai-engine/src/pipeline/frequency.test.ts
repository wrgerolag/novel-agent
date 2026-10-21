/**
 * 频率策略测试（S2-AI-06 / S2-QA-07 ③）：
 * 20 万字 checkpoint 连续 10 章只调用 2 次（第 1、6 章）；per_chapter 为 10 次；>100 万字每 10 章。
 */
import { describe, expect, it } from 'vitest';

import { auditInterval, memoryInterval, shouldAudit, shouldCallMemory } from './frequency';

function countCalls(input: {
  chapters: number;
  wordCount: number;
  mode: 'per_chapter' | 'checkpoint';
  checkpointEvery?: number;
}): number {
  let last: number | null = null;
  let calls = 0;
  for (let chapterNo = 1; chapterNo <= input.chapters; chapterNo += 1) {
    const decision = shouldCallMemory({
      chapterNo,
      lastMemoryChapterNo: last,
      wordCount: input.wordCount,
      mode: input.mode,
      ...(input.checkpointEvery === undefined ? {} : { checkpointEvery: input.checkpointEvery }),
    });
    if (decision.call) {
      calls += 1;
      last = chapterNo;
    }
  }
  return calls;
}

describe('memoryInterval / shouldCallMemory', () => {
  it('20 万字 checkpoint（每 5 章）：连续 10 章调用 2 次（第 1、6 章）', () => {
    expect(memoryInterval({ wordCount: 200_000, mode: 'checkpoint', checkpointEvery: 5 })).toBe(5);
    expect(countCalls({ chapters: 10, wordCount: 200_000, mode: 'checkpoint', checkpointEvery: 5 })).toBe(2);
  });

  it('per_chapter：连续 10 章调用 10 次', () => {
    expect(countCalls({ chapters: 10, wordCount: 200_000, mode: 'per_chapter' })).toBe(10);
  });

  it('>100 万字每 10 章；20–100 万字每 5 章', () => {
    expect(memoryInterval({ wordCount: 1_500_000, mode: 'checkpoint' })).toBe(10);
    expect(memoryInterval({ wordCount: 500_000, mode: 'checkpoint' })).toBe(5);
    expect(countCalls({ chapters: 20, wordCount: 1_500_000, mode: 'checkpoint' })).toBe(2);
  });

  it('首次必调用；间隔未到跳过并说明原因', () => {
    const first = shouldCallMemory({
      chapterNo: 1,
      lastMemoryChapterNo: null,
      wordCount: 300_000,
      mode: 'checkpoint',
      checkpointEvery: 5,
    });
    expect(first).toEqual({ call: true, interval: 5, reason: 'first' });
    const skip = shouldCallMemory({
      chapterNo: 4,
      lastMemoryChapterNo: 1,
      wordCount: 300_000,
      mode: 'checkpoint',
      checkpointEvery: 5,
    });
    expect(skip).toEqual({ call: false, interval: 5, reason: 'interval_skip' });
  });

  it('手动全量刷新不受策略限制（调用方直接跑 stage，不走 shouldCallMemory）', () => {
    // 这里只锁住「checkpoint 会跳过」这个前提，手动刷新由 API 层绕过。
    expect(
      shouldCallMemory({
        chapterNo: 3,
        lastMemoryChapterNo: 1,
        wordCount: 300_000,
        mode: 'checkpoint',
      }).call,
    ).toBe(false);
  });
});

describe('auditInterval / shouldAudit', () => {
  it('默认 5/10 章；postAudit 关闭时不自动巡检', () => {
    expect(auditInterval({ wordCount: 100_000 })).toBe(5);
    expect(auditInterval({ wordCount: 1_200_000 })).toBe(10);
    expect(
      shouldAudit({ chapterNo: 10, lastAuditChapterNo: null, wordCount: 100_000, postAudit: false }),
    ).toEqual({ call: false, interval: 5, reason: 'disabled' });
  });

  it('开启后按间隔触发（首次必跑）', () => {
    expect(
      shouldAudit({ chapterNo: 1, lastAuditChapterNo: null, wordCount: 100_000, postAudit: true }),
    ).toEqual({ call: true, interval: 5, reason: 'first' });
    expect(
      shouldAudit({ chapterNo: 6, lastAuditChapterNo: 1, wordCount: 100_000, postAudit: true }),
    ).toEqual({ call: true, interval: 5, reason: 'interval_reached' });
    expect(
      shouldAudit({ chapterNo: 3, lastAuditChapterNo: 1, wordCount: 100_000, postAudit: true }).call,
    ).toBe(false);
  });
});
