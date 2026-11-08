// @vitest-environment node
/**
 * 任务中心分区与速率：这两件事都容易「看起来对但数错了」，
 * 所以拆成纯函数单独钉——抽屉里只负责渲染。
 */
'use strict';

import { describe, expect, it } from 'vitest';
import type { TaskView } from '../api/client';
import {
  RATE_GAP_MS,
  advanceSamples,
  formatRate,
  pushRateSample,
  splitTasks,
  wordsPerMinute,
  type RateSample,
} from './task-board';

function task(id: string, status: string): TaskView {
  return {
    id,
    type: 'chapter_write_batch',
    status,
    doneUnits: 0,
    totalUnits: 10,
    errorCode: null,
    errorMessageJson: null,
  };
}

describe('splitTasks', () => {
  it('已完成/已取消进 settled，其余进 active', () => {
    const sections = splitTasks([
      task('a', 'running'),
      task('b', 'completed'),
      task('c', 'cancelled'),
      task('d', 'paused'),
    ]);
    expect(sections.active.map((item) => item.id)).toEqual(['a', 'd']);
    expect(sections.settled.map((item) => item.id)).toEqual(['b', 'c']);
  });

  it('失败的任务留在 active：它需要人点「继续」或「取消」，不是历史', () => {
    const sections = splitTasks([task('a', 'failed'), task('b', 'completed')]);
    expect(sections.active.map((item) => item.id)).toEqual(['a']);
    expect(sections.settled.map((item) => item.id)).toEqual(['b']);
  });

  it('active 排序：在跑 > 失败 > 暂停 > 排队，同权重保持原顺序', () => {
    const sections = splitTasks([
      task('q1', 'queued'),
      task('p1', 'paused'),
      task('f1', 'failed'),
      task('r1', 'running'),
      task('r2', 'running'),
      task('q2', 'queued'),
    ]);
    expect(sections.active.map((item) => item.id)).toEqual(['r1', 'r2', 'f1', 'p1', 'q1', 'q2']);
  });
});

describe('速率采样', () => {
  it('两个 2s 样本太近：不报速率（那是噪声，不是速度）', () => {
    const samples = pushRateSample(pushRateSample([], { at: 1000, words: 100 }), { at: 3000, words: 120 });
    expect(wordsPerMinute(samples)).toBeNull();
  });

  it('跨度满 1 分钟才出字/分', () => {
    let samples: readonly RateSample[] = [];
    for (let second = 0; second <= 120; second += 2) {
      samples = pushRateSample(samples, { at: second * 1000, words: 1000 + second * 20 });
    }
    // 每秒 20 字 → 1200 字/分
    expect(wordsPerMinute(samples)).toBe(1200);
    expect(formatRate(wordsPerMinute(samples))).toBe('约 1200 字/分');
  });

  it('字数没涨就是 null，不显示 0 字/分', () => {
    const samples = [
      { at: 0, words: 500 },
      { at: 60_000, words: 500 },
    ];
    expect(wordsPerMinute(samples)).toBeNull();
  });

  it('断档（抽屉关过）从新样本重新开始，不把空档摊进速率', () => {
    const before: RateSample[] = [
      { at: 0, words: 1000 },
      { at: 60_000, words: 2000 },
    ];
    const after = pushRateSample(before, { at: 60_000 + RATE_GAP_MS + 1000, words: 5000 });
    expect(after).toHaveLength(1);
    expect(after[0]?.words).toBe(5000);
  });

  it('字数回落（换任务/重置）也重开窗口，避免负速率', () => {
    const before: RateSample[] = [
      { at: 0, words: 5000 },
      { at: 60_000, words: 9000 },
    ];
    const after = pushRateSample(before, { at: 62_000, words: 30 });
    expect(after).toHaveLength(1);
  });

  it('窗口外的旧样本被裁掉', () => {
    const samples = pushRateSample([{ at: 0, words: 0 }], { at: 10 * 60_000, words: 100 });
    // 间隔 > RATE_GAP_MS 已经重开，这里再验一次纯窗口裁剪
    expect(samples).toHaveLength(1);
  });

  it('formatRate 收敛到十位/百位，不抖小数', () => {
    expect(formatRate(null)).toBeNull();
    expect(formatRate(0)).toBeNull();
    expect(formatRate(3)).toBe('约 10 字/分');
    expect(formatRate(87)).toBe('约 90 字/分');
    expect(formatRate(1234)).toBe('约 1200 字/分');
  });
});

describe('advanceSamples', () => {
  const empty: Record<string, readonly RateSample[]> = {};

  it('running 追加样本', () => {
    const next = advanceSamples(empty, [{ id: 'a', status: 'running', words: 100 }], 1000);
    expect(next.a).toEqual([{ at: 1000, words: 100 }]);
  });

  it('paused 冻结：样本原样留在表里，不追加也不清空', () => {
    const before: RateSample[] = [
      { at: 0, words: 100 },
      { at: 60_000, words: 2000 },
    ];
    const next = advanceSamples({ a: before }, [{ id: 'a', status: 'paused', words: 2000 }], 90_000);
    expect(next.a).toBe(before);
  });

  it('paused 但之前就没样本：不凭空造一条', () => {
    const next = advanceSamples(empty, [{ id: 'a', status: 'paused', words: 2000 }], 90_000);
    expect(next.a).toBeUndefined();
  });

  it('已完成/已取消/失败：样本丢弃，不继续占内存', () => {
    const before: RateSample[] = [{ at: 0, words: 100 }];
    const next = advanceSamples(
      { a: before, b: before, c: before },
      [
        { id: 'a', status: 'completed', words: 9000 },
        { id: 'b', status: 'cancelled', words: 9000 },
        { id: 'c', status: 'failed', words: 9000 },
      ],
      90_000,
    );
    expect(next).toEqual({});
  });
});
