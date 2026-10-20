/**
 * ZIP 读写薄封装（DOCX / EPUB 都是 ZIP + XML）。
 *
 * 用 jszip 而不是自研：解压就要处理 Zip64、数据描述符、多编码文件名这些边角，
 * 自己写只会把这些坑留到线上。包依赖集中在 `@novel/ai-engine` 一处（ADR-21 的同类纪律：
 * 「外部格式能力只允许在这一个包里 import」）。
 *
 * 失败一律抛 `ZipError`（带 code），绝不在打不开时返回空 Map——那样会让「损坏件」
 * 变成「解析成功、0 章」，EX-01 就废了。
 */

import JSZip from 'jszip';

export type ZipErrorCode = 'E_REF_ZIP_INVALID' | 'E_REF_ZIP_ENTRY_MISSING';

export class ZipError extends Error {
  readonly code: ZipErrorCode;

  constructor(code: ZipErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ZipError';
    this.code = code;
  }
}

export interface ZipEntry {
  readonly name: string;
  readonly data: Uint8Array;
}

/** 读入的 zip，提供按需解码（避免一次性把整个包解到内存）。 */
export interface ZipReader {
  /** 包内条目名（含目录前缀，UTF-8 解码后的相对路径）。 */
  names(): readonly string[];
  has(name: string): boolean;
  bytes(name: string): Promise<Uint8Array>;
  text(name: string): Promise<string>;
}

export async function readZip(buffer: Uint8Array | ArrayBuffer): Promise<ZipReader> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (error) {
    throw new ZipError('E_REF_ZIP_INVALID', `无法读取 ZIP：${(error as Error).message}`, {
      cause: error,
    });
  }

  const entries = new Map<string, JSZip.JSZipObject>();
  zip.forEach((relativePath, file) => {
    if (!file.dir) entries.set(relativePath, file);
  });

  const bytesOf = async (name: string): Promise<Uint8Array> => {
    const entry = entries.get(name);
    if (entry === undefined) {
      throw new ZipError('E_REF_ZIP_ENTRY_MISSING', `包内缺少条目：${name}`);
    }
    return entry.async('uint8array');
  };

  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    bytes: bytesOf,
    async text(name) {
      return new TextDecoder('utf-8').decode(await bytesOf(name));
    },
  };
}

export interface ZipWriteEntry {
  readonly name: string;
  readonly data: Uint8Array | string;
}

/** 生成 zip（fixtures 生成器用；DEFLATE）。 */
export async function writeZip(entries: readonly ZipWriteEntry[]): Promise<Buffer> {
  const zip = new JSZip();
  for (const entry of entries) zip.file(entry.name, entry.data as string);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', mimeType: '' });
}
