/**
 * 参考书文件名规则（纯函数）：清洗、截断、内容寻址后缀，以及存量改名计划的
 * 「跳过 / 改名 / 冲突」三档判定。改名会动用户库里的真实文件，判定必须可测。
 */
'use strict';

import { describe, expect, it } from 'vitest';
import {
  planRefTidy,
  refFileNameFor,
  refTitleSlug,
  type RefTidyRow,
} from './index';

describe('refTitleSlug / refFileNameFor', () => {
  it('清掉 Windows 与 POSIX 非法字符，全角标点保留', () => {
    expect(refTitleSlug('御兽：转生少女开局契约亡灵天灾 - 咖啡白熊猫')).toBe(
      '御兽：转生少女开局契约亡灵天灾 - 咖啡白熊猫',
    );
    expect(refTitleSlug('a<b>c:d"e|f?g*h/i\\j')).toBe('abcdefghij');
  });

  it('压扁空白、去掉尾部的点与空格、限 60 字', () => {
    expect(refTitleSlug('  坠落女王   第二卷  ')).toBe('坠落女王 第二卷');
    expect(refTitleSlug('坠落女王...   ')).toBe('坠落女王');
    const long = '记'.repeat(90);
    expect(Array.from(refTitleSlug(long))).toHaveLength(60);
  });

  it('空书名回落成「参考书」，不会因为清洗成空串产出隐藏文件或纯点名', () => {
    expect(refTitleSlug('')).toBe('参考书');
    expect(refTitleSlug('   ')).toBe('参考书');
    expect(refTitleSlug('...')).toBe('参考书');
    expect(refTitleSlug('<>')).toBe('参考书');
  });

  it('文件名带内容哈希前 8 位：同书名不同内容不撞车，同内容必然同名', () => {
    const base = { title: '坠落女王', format: 'txt' } as const;
    expect(refFileNameFor({ ...base, fileHash: '96d3211cc41d4167' })).toBe('坠落女王-96d3211c.txt');
    expect(refFileNameFor({ ...base, fileHash: 'aaaaaaaaaaaaaaaa' })).toBe('坠落女王-aaaaaaaa.txt');
    expect(refFileNameFor({ title: '坠落女王', fileHash: '96d3211cc41d4167', format: 'epub' })).toBe(
      '坠落女王-96d3211c.epub',
    );
    // 非十六进制/过短的哈希不进文件名（哈希是幂等去重的键，脏值不能被当成内容相同）
    expect(refFileNameFor({ ...base, fileHash: 'zz' })).toBe('坠落女王-unknown.txt');
  });
});

describe('planRefTidy', () => {
  const row = (over: Partial<RefTidyRow> & Pick<RefTidyRow, 'id'>): RefTidyRow => ({
    title: `书 ${over.id}`,
    filePath: `D:\\code\\book\\data\\refs\\library\\${over.id}.txt`,
    fileHash: '96d3211cc41d4167',
    format: 'txt',
    ...over,
  });

  it('UUID 名 → 可读名；目录前缀原样保留（反斜杠与正斜杠都支持）', () => {
    const plan = planRefTidy([
      row({ id: 'a1', title: '御兽契约录' }),
      row({ id: 'a2', title: '正斜杠的书', filePath: '/srv/data/refs/library/a2.txt' }),
    ]);
    expect(plan.renames.find((item) => item.id === 'a1')).toMatchObject({
      from: 'D:\\code\\book\\data\\refs\\library\\a1.txt',
      to: 'D:\\code\\book\\data\\refs\\library\\御兽契约录-96d3211c.txt',
    });
    expect(plan.renames.find((item) => item.id === 'a2')?.to).toBe(
      '/srv/data/refs/library/正斜杠的书-96d3211c.txt',
    );
    expect(plan.conflicts).toEqual([]);
    expect(plan.alreadyTidy).toEqual([]);
  });

  it('已经是目标名的跳过（脚本可重复执行）', () => {
    const plan = planRefTidy([
      row({ id: 'b1', title: '坠落女王', filePath: 'D:\\refs\\library\\坠落女王-96d3211c.txt' }),
    ]);
    expect(plan.alreadyTidy).toEqual(['b1']);
    expect(plan.renames).toEqual([]);
  });

  it('两本书清洗后同名且目标名撞上：整组都不动，只出冲突', () => {
    const plan = planRefTidy([
      row({ id: 'c1', title: 'a:b', filePath: 'D:\\refs\\library\\c1.txt' }),
      row({ id: 'c2', title: 'a"b', filePath: 'D:\\refs\\library\\c2.txt' }),
    ]);
    expect(plan.renames).toEqual([]);
    expect(plan.conflicts.map((item) => item.id).sort()).toEqual(['c1', 'c2']);
    expect(plan.conflicts[0]?.reason).toContain('目标名被 2 本书同时想要');
  });

  it('未知格式与路径里没有文件名都记冲突，不产出半截改名', () => {
    const plan = planRefTidy([
      row({ id: 'd1', format: 'mobi' }),
      row({ id: 'd2', filePath: 'no-separator.txt' }),
    ]);
    expect(plan.renames).toEqual([]);
    expect(plan.conflicts).toHaveLength(2);
    expect(plan.conflicts[0]?.reason).toContain('未知格式 mobi');
    expect(plan.conflicts[1]?.reason).toContain('路径里没有文件名');
  });
});
