/**
 * 全书章纲的分批规划（2026-11-06）。
 *
 * 用户实踩：L2 只给前 30 章、还只显示 20 章，后面的进度和 L1 卷纲脱节。
 * 这里钉住三件事：分批边界、卷归属（节奏约束靠它）、合批去重与缺号检测。
 */
import { describe, expect, it } from 'vitest';
import type { OutlineChapterInput } from '@novel/storage';

import {
  batchEventRepeatWarnings,
  findChapterGap,
  mergeL2Chapters,
  OUTLINE_L2_BATCH_CHAPTERS,
  planL2Batches,
  volumeForBatch,
  volumesOf,
} from './outline-l2';

function chapter(no: number): OutlineChapterInput {
  return {
    chapterNo: no,
    title: `第${String(no)}章`,
    events: ['事件'],
    infoGain: '信息',
    hook: `钩子${String(no)}`,
    function: '推进',
    wordTarget: 4_000,
  };
}

describe('planL2Batches', () => {
  it('200 章按 20 章一批 → 10 批，最后一批正好满', () => {
    const plans = planL2Batches(1, 200);
    expect(plans).toHaveLength(10);
    expect(plans[0]).toMatchObject({ batchNo: 1, batchCount: 10, startNo: 1, count: 20 });
    expect(plans[9]).toMatchObject({ batchNo: 10, startNo: 181, count: 20 });
  });

  it('末批不满时按实际章数给', () => {
    const plans = planL2Batches(1, 45);
    expect(plans.map((plan) => plan.count)).toEqual([OUTLINE_L2_BATCH_CHAPTERS, OUTLINE_L2_BATCH_CHAPTERS, 5]);
    expect(plans[2]).toMatchObject({ startNo: 41, count: 5 });
  });

  it('续写从第 51 章起：批次从 51 开始，不是从 1', () => {
    const plans = planL2Batches(51, 100);
    expect(plans[0]).toMatchObject({ startNo: 51, count: 20 });
    expect(plans[2]).toMatchObject({ startNo: 91, count: 10 });
  });

  it('总章数小于起始章 → 空计划（调用方会报错，不会静默成功）', () => {
    expect(planL2Batches(10, 5)).toEqual([]);
  });
});

describe('volumesOf / volumeForBatch', () => {
  const payload = {
    volumes: [
      { no: 1, title: '入局', chapterFrom: 1, chapterTo: 40, coreEvent: '被卖入青楼', goal: '活下来' },
      { no: 2, title: '脱身', chapterFrom: 41, chapterTo: 90, coreEvent: '第一次出逃', goal: '拿到钥匙' },
    ],
  };

  it('取卷界时跳过脏数据', () => {
    const volumes = volumesOf({ volumes: [...payload.volumes, { no: 3, chapterFrom: 10 }, null] });
    expect(volumes).toHaveLength(2);
    expect(volumes[0]?.title).toBe('入局');
  });

  it('本批起始章落在哪一卷就用哪一卷的节奏约束', () => {
    const volumes = volumesOf(payload);
    expect(volumeForBatch(volumes, 1, 20)?.volume.no).toBe(1);
    expect(volumeForBatch(volumes, 21, 40)?.volume.no).toBe(1);
    expect(volumeForBatch(volumes, 41, 60)?.volume.no).toBe(2);
  });

  it('跨卷批次要提示下一卷的起点', () => {
    const volumes = volumesOf(payload);
    const crossed = volumeForBatch(volumes, 31, 50);
    expect(crossed?.volume.no).toBe(1);
    expect(crossed?.crossesInto?.no).toBe(2);
    expect(crossed?.crossesInto?.chapterFrom).toBe(41);
  });
});

describe('mergeL2Chapters / findChapterGap', () => {
  it('合批按章号排序、重复章号保留后到的（重问修正优先）', () => {
    const merged = mergeL2Chapters([
      [chapter(2), chapter(1)],
      [{ ...chapter(2), title: '修正后的第2章' }],
    ]);
    expect(merged.map((item) => item.chapterNo)).toEqual([1, 2]);
    expect(merged[1]?.title).toBe('修正后的第2章');
  });

  it('缺号能被找出来（取消/漏写时提示作者）', () => {
    expect(findChapterGap([chapter(1), chapter(3)], 1, 3)).toBe(2);
    expect(findChapterGap([chapter(1), chapter(2), chapter(3)], 1, 3)).toBeNull();
  });
});

describe('C5：L2 批内事件重复检查', () => {
  it('批内多数章都围绕同一个动作词 → 出警告', () => {
    const chapters: OutlineChapterInput[] = Array.from({ length: 10 }, (_, i) => ({
      chapterNo: i + 1,
      title: `第${String(i + 1)}章`,
      events: i < 8 ? ['林晚遭遇袭击，反击成功突破封锁', '林晚追查线索'] : ['林晚整理档案', '馆里来了新同事'],
      infoGain: '信息',
      hook: `钩子${String(i + 1)}`,
    }));
    const warnings = batchEventRepeatWarnings(chapters);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain('反击');
  });

  it('各章事件各讲各的 → 无警告', () => {
    const words = ['追查线索', '整理档案', '新同事来访', '深夜复盘', '核对账册', '走访旧邻', '翻阅旧报', '雨夜守摊'];
    const chapters: OutlineChapterInput[] = words.map((event, i) => ({
      chapterNo: i + 1,
      title: `第${String(i + 1)}章`,
      events: [event],
      infoGain: '信息',
      hook: `钩子${String(i + 1)}`,
    }));
    expect(batchEventRepeatWarnings(chapters)).toHaveLength(0);
  });

  it('批太小（<5 章）不检查', () => {
    const chapters: OutlineChapterInput[] = [1, 2, 3].map((no) => ({
      chapterNo: no,
      events: ['遭遇袭击反击突破'],
    }));
    expect(batchEventRepeatWarnings(chapters)).toHaveLength(0);
  });
});
