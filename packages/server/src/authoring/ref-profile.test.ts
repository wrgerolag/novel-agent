/**
 * 画像文本拼装的单元测试（0052 书籍画像推荐层）。
 *
 * 拼装是确定性规则，必须单测钉死：截断上限、空白折叠、分段合并——
 * 拼错最贵的后果不是报错，而是「画像悄悄变成了正文大杂烩」，推荐质量劣化还没人知道。
 */
import { describe, expect, it } from 'vitest';

import { buildRefProfileText, refProfileSourceHash } from './ref-profile';
import {
  REF_PROFILE_EXCERPT_CHARS,
  REF_PROFILE_EXCERPT_SLOTS,
  REF_PROFILE_MAX_CHARS,
  REF_PROFILE_TITLE_SLOTS,
} from '@novel/storage';

describe('buildRefProfileText', () => {
  it('按「书名 → 章节标题 → 正文节选」三段拼装', () => {
    const text = buildRefProfileText({
      title: '末世囤货指南',
      chapterTitles: ['第一章 觉醒', '第二章 囤货'],
      excerpts: ['林越把最后一箱矿泉水搬进地下室。'],
    });
    expect(text).toContain('《末世囤货指南》');
    expect(text).toContain('章节标题：第一章 觉醒 / 第二章 囤货');
    expect(text).toContain('正文节选：');
    expect(text).toContain('林越把最后一箱矿泉水搬进地下室。');
    expect(text.length).toBeLessThanOrEqual(REF_PROFILE_MAX_CHARS);
  });

  it('书名里的换行与多余空白折叠成单空格（导出文件的排版噪声不进画像）', () => {
    const text = buildRefProfileText({
      title: '  记忆\t档案馆\n（第二部）  ',
      chapterTitles: ['第一章\n 觉醒'],
      excerpts: [],
    });
    expect(text).toContain('《记忆 档案馆 （第二部）》');
    expect(text).toContain('章节标题：第一章 觉醒');
  });

  it('空标题落「（未命名）」，空材料只出书名行', () => {
    const text = buildRefProfileText({ title: '   ', chapterTitles: [], excerpts: [] });
    expect(text).toBe('（未命名）');
  });

  it('章节标题最多取前 N 条，每条截断，标题行整体截断', () => {
    const many = Array.from({ length: REF_PROFILE_TITLE_SLOTS + 20 }, (_, i) => `第${String(i + 1)}章`.padEnd(45, '甲'));
    const text = buildRefProfileText({ title: '书', chapterTitles: many, excerpts: [] });
    expect(text).toContain('章节标题：');
    // 整行硬顶 800：超出部分丢弃，而不是让标题挤掉正文节选的预算
    const titlesLine = text.split('\n').find((line) => line.startsWith('章节标题：')) ?? '';
    expect(titlesLine.length).toBeLessThanOrEqual('章节标题：'.length + 800);
  });

  it('正文节选最多 N 段，每段截断到上限', () => {
    const long = '字'.repeat(REF_PROFILE_EXCERPT_CHARS + 100);
    const text = buildRefProfileText({
      title: '书',
      chapterTitles: [],
      excerpts: Array.from({ length: REF_PROFILE_EXCERPT_SLOTS + 3 }, () => long),
    });
    const excerptCount = text.split('----').length;
    expect(excerptCount).toBe(REF_PROFILE_EXCERPT_SLOTS);
    // 「节选段」= '----' 之间除首部（书名行 + 正文节选：标头）外的正文；
    // 首段先剥掉前两行再量，避免把书名与标头算进节选长度。
    const parts = text.split('----');
    for (let i = 0; i < parts.length; i += 1) {
      const raw = parts[i] ?? '';
      const body = (i === 0 ? raw.split('\n').slice(2).join('\n') : raw).trim();
      expect(body.length).toBeLessThanOrEqual(REF_PROFILE_EXCERPT_CHARS);
      expect(body.length).toBeGreaterThan(0);
    }
  });

  it('总长恒不超过上限（任何输入组合）', () => {
    const text = buildRefProfileText({
      title: '超'.repeat(500),
      chapterTitles: Array.from({ length: 60 }, () => '章'.repeat(60)),
      excerpts: Array.from({ length: 10 }, () => '文'.repeat(2000)),
    });
    expect(text.length).toBeLessThanOrEqual(REF_PROFILE_MAX_CHARS);
  });
});

describe('refProfileSourceHash', () => {
  it('同文本同指纹，文本差一位指纹不同', () => {
    const a = buildRefProfileText({ title: '书A', chapterTitles: ['第一章'], excerpts: ['正文。'] });
    const b = buildRefProfileText({ title: '书A', chapterTitles: ['第一章'], excerpts: ['正文..'] });
    expect(refProfileSourceHash(a)).toBe(refProfileSourceHash(a));
    expect(refProfileSourceHash(a)).not.toBe(refProfileSourceHash(b));
    expect(refProfileSourceHash(a)).toMatch(/^[0-9a-f]{64}$/u);
  });
});
