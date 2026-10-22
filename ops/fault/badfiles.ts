/**
 * 坏文件生成器（S2-QA-03）：4 类不可解析/危险输入，用于验证 EX-01 隔离。
 *
 * 产物在 `fixtures/bad/`（gitignore 已忽略大文件；本脚本可重复执行、覆盖写）。
 * 用法：tsx ops/fault/badfiles.ts [--out=fixtures/bad]
 */
'use strict';

import { mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const BAD_FILE_KINDS = ['empty_txt', 'truncated_docx', 'fake_epub', 'oversize_txt'] as const;
export type BadFileKind = (typeof BAD_FILE_KINDS)[number];

export interface BadFile {
  readonly kind: BadFileKind;
  readonly path: string;
  readonly sizeBytes: number;
  readonly note: string;
}

/** 参考书上限 200MB（server MAX_REF_BYTES）；生成 200MB+1 的空洞文件。 */
const OVERSIZE_BYTES = 200 * 1024 * 1024 + 1;

export async function generateBadFiles(outDir: string): Promise<readonly BadFile[]> {
  await mkdir(outDir, { recursive: true });
  const files: BadFile[] = [];

  const emptyPath = join(outDir, 'empty.txt');
  await writeFile(emptyPath, '');
  files.push({ kind: 'empty_txt', path: emptyPath, sizeBytes: 0, note: '空文件（0 字节）' });

  const docxPath = join(outDir, 'truncated.docx');
  await writeFile(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  files.push({ kind: 'truncated_docx', path: docxPath, sizeBytes: 4, note: '只有 ZIP 头的截断 docx' });

  const epubPath = join(outDir, 'fake.epub');
  await writeFile(epubPath, '这不是 zip，只是后缀名');
  files.push({ kind: 'fake_epub', path: epubPath, sizeBytes: 24, note: '伪造 epub（非 zip）' });

  const oversizePath = join(outDir, 'oversize.txt');
  const handle = await open(oversizePath, 'w');
  try {
    await handle.truncate(OVERSIZE_BYTES); // 稀疏文件，不实际占用磁盘
  } finally {
    await handle.close();
  }
  files.push({
    kind: 'oversize_txt',
    path: oversizePath,
    sizeBytes: OVERSIZE_BYTES,
    note: '超过 200MB 上限（稀疏文件）',
  });

  return files;
}

async function main(): Promise<void> {
  const arg = process.argv.find((item) => item.startsWith('--out='));
  const outDir = arg === undefined ? 'fixtures/bad' : arg.slice('--out='.length);
  const files = await generateBadFiles(outDir);
  console.log(JSON.stringify({ outDir, files }, null, 2));
}

const invokedDirectly = process.argv[1]?.replace(/\\/gu, '/').endsWith('ops/fault/badfiles.ts') ?? false;
if (invokedDirectly) {
  void main().catch((error: unknown) => {
    console.error(`[badfiles] 失败：${(error as Error).message}`);
    process.exitCode = 1;
  });
}
