/**
 * S1-API-03 导出冒烟：生成 20 章 txt/docx/epub，并用官方 EPUBCheck 5.1.0 校验 epub。
 *
 * 产物：data/exports/qa03-smoke.{txt,docx,epub}（data/ 已 gitignore）。
 * 运行：`pnpm ops:export-smoke`
 */
'use strict';

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { generateManuscriptFixture } from '@novel/ai-engine';
import epubcheckJar from 'epubcheck-assets';

import { buildExport } from '../packages/server/src/transfer/exporter';

const execFileAsync = promisify(execFile);

async function main(): Promise<void> {
  const fixture = generateManuscriptFixture();
  const chapters = fixture.chapters.map((chapter) => ({
    chapterNo: chapter.chapterNo,
    volumeNo: 1,
    title: chapter.title,
    body: chapter.body,
  }));
  const outDir = resolve('data/exports');
  await mkdir(outDir, { recursive: true });
  const paths: string[] = [];
  // 批次 7.1：print 是 A4 打印稿（docx 容器），与 docx 一起落到 data/exports 供人工检查
  for (const format of ['txt', 'docx', 'print', 'epub'] as const) {
    const built = await buildExport({
      title: '导出冒烟·记忆档案馆',
      format,
      chapters,
      includeAiNotice: true,
    });
    const ext = format === 'print' ? 'print.docx' : format;
    const path = resolve(outDir, `qa03-smoke.${ext}`);
    await writeFile(path, built.buffer);
    paths.push(path);
    console.log(`${format}: ${path}（${String(built.buffer.byteLength)} 字节 / ${String(built.wordCount)} 字）`);
  }
  const epubPath = resolve(outDir, 'qa03-smoke.epub');
  const { stdout, stderr } = await execFileAsync(
    'java',
    ['-jar', epubcheckJar, epubPath],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  const output = `${stdout}${stderr}`.trim();
  console.log(output || '(EPUBCheck 无输出)');
  if (/error/iu.test(output) && !/No errors/iu.test(output)) {
    throw new Error('EPUBCheck 报告错误');
  }
  console.log('EPUBCheck 通过（20 章 + AI 说明）');
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
