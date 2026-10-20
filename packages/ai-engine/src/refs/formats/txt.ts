/**
 * TXT 解析：编码识别。
 *
 * 中文 txt 的现实分布：UTF-8（多数）、UTF-8 BOM（Windows 记事本）、UTF-16LE（老导出）、
 * GBK/GB18030（盗版站与老盘资源）。前三种要靠 BOM 或严格解码区分，第四种必须显式支持——
 * 否则用户拿到的会是「解析成功、满屏乱码」，比报错更糟。
 */

import { RefParseError } from '../errors';
import { normalizeText } from '../text';

const UTF8_BOM = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM = [0xff, 0xfe];
const UTF16BE_BOM = [0xfe, 0xff];

function startsWith(bytes: Uint8Array, sig: readonly number[]): boolean {
  return sig.every((b, i) => bytes[i] === b);
}

/** GBK 是否可用取决于 Node 的 ICU 编译选项；不可用时必须显式报告，不能悄悄退回 UTF-8。 */
function tryDecode(bytes: Uint8Array, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function gbkAvailable(): boolean {
  return tryDecode(new Uint8Array([0xd6, 0xd0]), 'gbk') === '中';
}

/**
 * 字节 → 纯文本（已归一化）。
 *
 * 优先级：BOM 显式指定 > UTF-8 严格解码 > GBK > GB18030 > 抛错。
 * **绝不**用非严格的 UTF-8 解码兜底：它会把每个非法字节换成 U+FFFD，
 * 文本看起来正常，但 trgm 索引里全是垃圾三元组，检索实际失效。
 */
export function decodePlainText(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    throw new RefParseError('E_REF_EMPTY', '文件为空（0 字节）');
  }

  let body = bytes;
  if (startsWith(bytes, UTF8_BOM)) {
    const text = tryDecode(body.subarray(3), 'utf-8');
    if (text === null) throw new RefParseError('E_REF_ENCODING', '含 UTF-8 BOM 但正文不是合法 UTF-8');
    return normalizeText(text);
  }
  if (startsWith(bytes, UTF16LE_BOM) && !startsWith(bytes, UTF8_BOM)) {
    return normalizeText(new TextDecoder('utf-16le').decode(body.subarray(2)));
  }
  if (startsWith(bytes, UTF16BE_BOM)) {
    const swapped = swapBytes(body.subarray(2));
    return normalizeText(new TextDecoder('utf-16le').decode(swapped));
  }

  const utf8 = tryDecode(body, 'utf-8');
  if (utf8 !== null) return normalizeText(utf8);

  for (const encoding of ['gbk', 'gb18030']) {
    const decoded = tryDecode(body, encoding);
    if (decoded !== null) return normalizeText(decoded);
  }

  throw new RefParseError(
    'E_REF_ENCODING',
    '无法识别编码：既不是合法 UTF-8，也不是 GBK/GB18030（请另存为 UTF-8 后重试）',
  );
}

function swapBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length - (bytes.length % 2));
  for (let i = 0; i < out.length; i += 2) {
    out[i] = bytes[i + 1] as number;
    out[i + 1] = bytes[i] as number;
  }
  return out;
}
