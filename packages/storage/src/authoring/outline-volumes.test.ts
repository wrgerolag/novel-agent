/**
 * 章纲落成章节的两块纯函数：卷区间解析与章号归属。
 *
 * 卷区间来自模型写的 L1 payload，缺字段、写成字符串、范围倒挂都会真发生；
 * 这里要保证的是「解析失败最坏也只是全归第 1 卷」，而不是让建章整件事抛错。
 */
import { describe, expect, it } from 'vitest';

import { parseOutlineVolumes, resolveVolumeNo } from './pg-store';

describe('parseOutlineVolumes', () => {
  it('取出可用的卷区间并按卷号排序', () => {
    const volumes = parseOutlineVolumes({
      volumes: [
        { no: 2, title: '卷二', chapterFrom: 21, chapterTo: 45 },
        { no: 1, title: '卷一', chapterFrom: 1, chapterTo: 20 },
      ],
    });
    expect(volumes).toEqual([
      { no: 1, chapterFrom: 1, chapterTo: 20 },
      { no: 2, chapterFrom: 21, chapterTo: 45 },
    ]);
  });

  it('容忍字符串数字与小数卷号', () => {
    expect(parseOutlineVolumes({ volumes: [{ no: '2', chapterFrom: '10', chapterTo: '20.9' }] })).toEqual([
      { no: 2, chapterFrom: 10, chapterTo: 20 },
    ]);
  });

  it('丢弃缺字段、倒挂与非正的区间', () => {
    const volumes = parseOutlineVolumes({
      volumes: [
        { no: 1, chapterFrom: 1 },
        { no: 2, chapterFrom: 30, chapterTo: 21 },
        { no: 0, chapterFrom: 1, chapterTo: 5 },
        { no: 3, chapterFrom: 0, chapterTo: 9 },
        { no: 4, chapterFrom: 1, chapterTo: 8 },
      ],
    });
    expect(volumes).toEqual([{ no: 4, chapterFrom: 1, chapterTo: 8 }]);
  });

  it('payload 不是对象、volumes 不是数组时返回空', () => {
    expect(parseOutlineVolumes(null)).toEqual([]);
    expect(parseOutlineVolumes(undefined)).toEqual([]);
    expect(parseOutlineVolumes('volumes')).toEqual([]);
    expect(parseOutlineVolumes([])).toEqual([]);
    expect(parseOutlineVolumes({ volumes: null })).toEqual([]);
    expect(parseOutlineVolumes({ volumes: ['x', 1, null] })).toEqual([]);
  });
});

describe('resolveVolumeNo', () => {
  const volumes = parseOutlineVolumes({
    volumes: [
      { no: 1, chapterFrom: 1, chapterTo: 20 },
      { no: 2, chapterFrom: 21, chapterTo: 45 },
    ],
  });

  it('落在区间内取该卷', () => {
    expect(resolveVolumeNo(1, volumes)).toBe(1);
    expect(resolveVolumeNo(20, volumes)).toBe(1);
    expect(resolveVolumeNo(21, volumes)).toBe(2);
    expect(resolveVolumeNo(45, volumes)).toBe(2);
  });

  it('落在所有区间之外归第 1 卷', () => {
    expect(resolveVolumeNo(46, volumes)).toBe(1);
    expect(resolveVolumeNo(999, volumes)).toBe(1);
  });

  it('没有卷区间时一律第 1 卷', () => {
    expect(resolveVolumeNo(7, [])).toBe(1);
  });

  it('区间重叠时取靠前的一卷', () => {
    const overlapping = parseOutlineVolumes({
      volumes: [
        { no: 2, chapterFrom: 15, chapterTo: 40 },
        { no: 1, chapterFrom: 1, chapterTo: 20 },
      ],
    });
    expect(resolveVolumeNo(18, overlapping)).toBe(1);
  });
});
