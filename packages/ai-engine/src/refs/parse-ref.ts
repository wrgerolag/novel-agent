/**
 * 参考书解析编排：字节 → 纯文本 → 章 → 块。
 *
 * 格式判定**先看魔数再看扩展名**：`.docx` 扩展名但内容是乱码的情况太常见（下载器改名、
 * WPS 另存错格式），只信扩展名会把错误推迟到 ZipError，文案里出现「ZIP」而不是「docx」，
 * 用户根本看不懂该重下还是另存。
 */

import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

import { detectChapters, type DetectedChapter } from './chapter-split';
import { chunkDocument, type ChunkDraft, type ChunkOptions } from './chunk';
import { RefParseError } from './errors';
import { countWords, normalizeText } from './text';
import { parseDocx } from './formats/docx';
import { parseEpub } from './formats/epub';
import { decodePlainText } from './formats/txt';

export type RefFormat = 'txt' | 'docx' | 'epub';

/** 单本上限：超过就不是小说而是数据集，拒给明确错误而不是让进程吃满内存。 */
export const MAX_REF_BYTES = 200 * 1024 * 1024;

export interface ParsedBook {
  readonly format: RefFormat;
  readonly text: string;
  readonly wordCount: number;
  readonly chapters: readonly DetectedChapter[];
  readonly chunks: readonly ChunkDraft[];
  /**
   * 分段耗时（毫秒）。验收要分别卡「解析 ≤90s」与「切块 ≤90s」，
   * 混在一起测会让其中一个阶段退化时被另一个阶段的富余掩盖。
   */
  readonly timings: {
    readonly extractMs: number;
    readonly chapterMs: number;
    readonly chunkMs: number;
  };
}

export interface ParseBookInput extends ChunkOptions {
  /** 磁盘路径（与 `bytes` 二选一；都给时以 bytes 为准，便于测试注入）。 */
  readonly filePath?: string;
  readonly bytes?: Uint8Array;
  /** 用于扩展名兜底的文件名。 */
  readonly fileName?: string;
  /**
   * 是否对超长章做回退切分（默认 true，参考书导入用）。
   * 导入自己的稿件要传 false：那条路径本来就有「识别不到标题 → 按 3000 字硬切 + 记 `import_degraded`」
   * 的降级链路（EX-19），先切窗口会让降级判定失效，用户也就看不到「章节识别失败，可手工调整」的提示。
   */
  readonly splitOversizedChapters?: boolean;
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

function isZip(bytes: Uint8Array): boolean {
  return ZIP_MAGIC.every((b, i) => bytes[i] === b);
}

/**
 * 判定格式。抛 `E_REF_FORMAT_UNKNOWN` 时**不静默猜测**——参考书是用户主动导入的资产，
 * 猜错会污染一整部作品的检索结果。
 */
export function detectFormat(bytes: Uint8Array, fileName?: string): RefFormat {
  if (isZip(bytes)) {
    const ext = extname(fileName ?? '').toLowerCase();
    if (ext === '.docx') return 'docx';
    if (ext === '.epub') return 'epub';
    // ZIP 但无可信扩展名：docx 与 epub 的包结构差异在解析期才能确认，
    // 这里猜错会让「 supported 格式」变成「解析到一半炸」，不如一开始就让用户保留扩展名。
    throw new RefParseError(
      'E_REF_FORMAT_UNKNOWN',
      'ZIP 包但缺少 .docx/.epub 扩展名，无法判断电子书格式（请补全扩展名后重试）',
    );
  }
  const ext = extname(fileName ?? '').toLowerCase();
  if (ext === '.txt' || ext === '.text') return 'txt';
  if (ext === '.docx' || ext === '.epub') {
    throw new RefParseError(
      'E_REF_ZIP_INVALID',
      `扩展名 ${ext} 但文件不是 ZIP 包（下载不完整或假的 ${ext}，请重新导出）`,
    );
  }
  throw new RefParseError('E_REF_FORMAT_UNKNOWN', `不支持的格式：${ext || '(无扩展名)'}`);
}

export async function parseBook(input: ParseBookInput): Promise<ParsedBook> {
  let bytes = input.bytes;
  if (bytes === undefined) {
    if (input.filePath === undefined) {
      throw new RefParseError('E_REF_IO', '既没有 filePath 也没有 bytes');
    }
    try {
      bytes = new Uint8Array(await readFile(input.filePath));
    } catch (error) {
      throw new RefParseError('E_REF_IO', `读取失败：${(error as Error).message}`, { cause: error });
    }
  }
  if (bytes.length === 0) {
    // 空文件要在「格式判定」之前判：否则 .docx 空件会报「不是 ZIP 包」，
    // 而用户真正的问题是「文件是空的」（可能是下载中断）。
    throw new RefParseError('E_REF_EMPTY', '文件为空（0 字节）');
  }
  if (bytes.length > MAX_REF_BYTES) {
    throw new RefParseError(
      'E_REF_TOO_LARGE',
      `单本上限 ${String(Math.floor(MAX_REF_BYTES / 1024 / 1024))}MB，当前 ${String(Math.floor(bytes.length / 1024 / 1024))}MB`,
    );
  }

  const fileName = input.fileName ?? input.filePath;
  const format = detectFormat(bytes, fileName);

  const t0 = Date.now();
  const raw =
    format === 'txt'
      ? decodePlainText(bytes)
      : normalizeText(format === 'docx' ? await parseDocx(bytes) : await parseEpub(bytes));
  const t1 = Date.now();

  if (raw.trim().length === 0) {
    throw new RefParseError('E_REF_EMPTY', '解析后正文为空');
  }

  const chapters = detectChapters(raw, countWords, {
    splitOversized: input.splitOversizedChapters !== false,
  });
  const t2 = Date.now();
  const chunks = chunkDocument(
    raw,
    chapters,
    input.size === undefined && input.overlap === undefined
      ? {}
      : { ...(input.size === undefined ? {} : { size: input.size }), ...(input.overlap === undefined ? {} : { overlap: input.overlap }) },
  );

  return {
    format,
    text: raw,
    wordCount: countWords(raw),
    chapters,
    chunks,
    timings: { extractMs: t1 - t0, chapterMs: t2 - t1, chunkMs: Date.now() - t2 },
  };
}
