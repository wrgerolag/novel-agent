/**
 * 「在文件夹中显示」的路径收口：只许打开参考书库里的书，挡掉任意路径与 `..` 穿越。
 */
'use strict';

import { describe, expect, it } from 'vitest';
import { isRefLibraryFile, refLibraryDirOf } from './ref-files';

describe('isRefLibraryFile', () => {
  it('接受库目录下的「书名-8 位哈希」文件（Windows 与 POSIX 都行、大小写不敏感）', () => {
    expect(isRefLibraryFile('D:\\code\\book\\data\\refs\\library\\御兽：转生少女-96d3211c.txt')).toBe(true);
    expect(isRefLibraryFile('D:\\Write_Book\\refs\\library\\坠落女王-abcdef01.epub')).toBe(true);
    expect(isRefLibraryFile('/srv/novel/refs/library/书-1234abcd.docx')).toBe(true);
    expect(isRefLibraryFile('/srv/novel/REFS/LIBRARY/书-1234abcd.TXT')).toBe(true);
  });

  it('拒绝：非绝对路径、不在 refs/library 下、文件名不合规则、扩展名不是参考书格式', () => {
    expect(isRefLibraryFile('')).toBe(false);
    expect(isRefLibraryFile('   ')).toBe(false);
    expect(isRefLibraryFile('refs/library/书-1234abcd.txt')).toBe(false);
    expect(isRefLibraryFile('C:\\Users\\me\\Desktop\\书-1234abcd.txt')).toBe(false);
    expect(isRefLibraryFile('D:\\code\\book\\data\\refs\\library\\803760d5-2672-4ced-9a8e-b52963c44746.txt')).toBe(false);
    expect(isRefLibraryFile('D:\\code\\book\\data\\refs\\library\\书-12345.txt')).toBe(false);
    expect(isRefLibraryFile('D:\\code\\book\\data\\refs\\library\\书-1234abcd.exe')).toBe(false);
    expect(isRefLibraryFile('D:\\code\\book\\data\\notes\\library\\书-1234abcd.txt')).toBe(false);
  });

  it('拒绝用 .. 从库里穿到别处（先归一化再判父目录）', () => {
    expect(isRefLibraryFile('D:\\code\\book\\data\\refs\\library\\..\\..\\..\\Windows\\system32\\cmd.exe')).toBe(false);
    const trick = 'D:\\code\\book\\data\\refs\\library\\..\\private\\x-1234abcd.txt';
    expect(isRefLibraryFile(trick)).toBe(false);
    expect(isRefLibraryFile('D:\\code\\book\\data\\refs\\library\\sub\\x-1234abcd.txt')).toBe(false);
  });
});

describe('refLibraryDirOf', () => {
  it('给出文件所在目录（说明文字用）', () => {
    expect(refLibraryDirOf('D:\\code\\book\\data\\refs\\library\\书-1234abcd.txt').toLowerCase())
      .toBe('d:\\code\\book\\data\\refs\\library');
  });
});
