/**
 * 参考书文件名改名（tidyRefFiles）的确定性用例：
 * 文件真放进临时目录、哈希真算，故障分支用注入的 fs 精确制造。
 * 这里护的是「宁可留 UUID 名，也不能让 refs.file_path 指向内容已经不是这本书的文件」。
 */
'use strict';

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hashFile, tidyRefFiles, type RefTidyFs } from './ref-files';
import type { RefFileRecord } from '@novel/storage';

let dir = '';
let rows: RefFileRecord[] = [];
let paths: Map<string, string>; // refId -> 当前 file_path（模拟 refs 表）
let setFilePathCalls: { id: string; filePath: string }[];
let refuseWrite = false;

function storeStub() {
  return {
    async listRefFiles() {
      return rows;
    },
    async setRefFilePath(id: string, filePath: string) {
      setFilePathCalls.push({ id, filePath });
      if (refuseWrite) return false;
      paths.set(id, filePath);
      return true;
    },
  };
}

const realFs: RefTidyFs = {
  rename: (from, to) => rename(from, to),
  stat: async (path) => ({ sizeBytes: (await stat(path)).size }),
  exists: (path) => existsSync(path),
  hash: (path) => hashFile(path),
};

async function makeBook(id: string, title: string, body: string): Promise<RefFileRecord> {
  const fileHash = createHash('sha256').update(body, 'utf8').digest('hex');
  const filePath = join(dir, 'refs', 'library', `${id}.txt`);
  await writeFile(filePath, body, 'utf8');
  return {
    id,
    title,
    format: 'txt',
    filePath,
    fileHash,
    sizeBytes: Buffer.byteLength(body, 'utf8'),
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'novel-refs-tidy-'));
  await mkdir(join(dir, 'refs', 'library'), { recursive: true });
  paths = new Map();
  setFilePathCalls = [];
  refuseWrite = false;
  const a = await makeBook('a1', '御兽：转生少女', '第一章 契约\n\n亡灵天灾醒了。');
  const b = await makeBook('b2', '坠落女王 第二卷', '第一章 利维坦\n\n海面上浮起影子。');
  rows = [a, b];
  paths.set(a.id, a.filePath);
  paths.set(b.id, b.filePath);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('tidyRefFiles', () => {
  it('默认 dry-run：出计划但文件与库都不动', async () => {
    const report = await tidyRefFiles(storeStub(), { fs: realFs });
    expect(report.apply).toBe(false);
    expect(report.renames).toHaveLength(2);
    expect(report.renames[0]?.to).toMatch(/御兽：转生少女-[0-9a-f]{8}\.txt$/u);
    expect(setFilePathCalls).toEqual([]);
    expect(existsSync(join(dir, 'refs', 'library', 'a1.txt'))).toBe(true);
    expect(await readdir(join(dir, 'refs', 'library'))).toEqual(['a1.txt', 'b2.txt']);
  });

  it('--apply：磁盘文件名与 refs.file_path 一起改，内容没变', async () => {
    const report = await tidyRefFiles(storeStub(), { apply: true, fs: realFs });
    expect(report.failed).toEqual([]);
    expect(report.renames).toHaveLength(2);
    const library = join(dir, 'refs', 'library');
    const expectedA = `御兽：转生少女-${rows[0]!.fileHash.slice(0, 8)}.txt`;
    const expectedB = `坠落女王 第二卷-${rows[1]!.fileHash.slice(0, 8)}.txt`;
    expect((await readdir(library)).sort()).toEqual([expectedA, expectedB].sort());
    expect(paths.get('a1')).toBe(join(library, expectedA));
    expect(paths.get('b2')).toBe(join(library, expectedB));
    expect(existsSync(join(library, expectedA))).toBe(true);
    const body = await readFile(join(library, expectedA), 'utf8');
    expect(body).toContain('亡灵天灾醒了');
    expect(await hashFile(join(library, expectedA))).toBe(rows[0]?.fileHash);
  });

  it('跑第二次全落在「已是可读名」，一行不再动（幂等）', async () => {
    await tidyRefFiles(storeStub(), { apply: true, fs: realFs });
    rows = rows.map((row) => ({ ...row, filePath: paths.get(row.id) ?? row.filePath }));
    const callsBefore = setFilePathCalls.length;
    const again = await tidyRefFiles(storeStub(), { apply: true, fs: realFs });
    expect(again.renames).toEqual([]);
    expect(again.alreadyTidy).toEqual(['a1', 'b2']);
    expect(setFilePathCalls).toHaveLength(callsBefore);
  });

  it('改名后哈希对不上：把文件退回原名并记 failed，绝不写库', async () => {
    const poisoned: RefTidyFs = {
      ...realFs,
      hash: async () => 'ffffffffffffffff',
    };
    const report = await tidyRefFiles(storeStub(), { apply: true, fs: poisoned });
    expect(report.failed).toHaveLength(2);
    expect(report.failed[0]?.reason).toContain('改名后内容校验不过');
    expect(paths.get('a1')).toBe(join(dir, 'refs', 'library', 'a1.txt'));
    expect(existsSync(join(dir, 'refs', 'library', 'a1.txt'))).toBe(true);
    expect(setFilePathCalls).toEqual([]);
  });

  it('写库被拒时同样回滚文件名', async () => {
    refuseWrite = true;
    const report = await tidyRefFiles(storeStub(), { apply: true, fs: realFs });
    expect(report.failed.map((item) => item.id).sort()).toEqual(['a1', 'b2']);
    expect(existsSync(join(dir, 'refs', 'library', 'a1.txt'))).toBe(true);
  });

  it('目标名已被别的文件占着：不动并说明原因', async () => {
    const taken = join(dir, 'refs', 'library', '御兽：转生少女-00000000.txt');
    await writeFile(taken, '占位的文件', 'utf8');
    rows = [{ ...rows[0]!, fileHash: '0'.repeat(64) }];
    const report = await tidyRefFiles(storeStub(), { apply: true, fs: realFs });
    expect(report.failed[0]?.reason).toContain('目标文件名已被占用');
    expect(await readFile(taken, 'utf8')).toBe('占位的文件');
  });

  it('磁盘上没有原文件：记 missing，不动库', async () => {
    await rm(join(dir, 'refs', 'library', 'a1.txt'));
    const report = await tidyRefFiles(storeStub(), { apply: true, fs: realFs });
    expect(report.missing.map((item) => item.id)).toEqual(['a1']);
    expect(report.renames.map((item) => item.id)).toEqual(['b2']);
    expect(paths.get('a1')).toBe(join(dir, 'refs', 'library', 'a1.txt'));
  });
});
