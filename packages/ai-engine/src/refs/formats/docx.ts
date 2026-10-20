/**
 * DOCX 解析：`word/document.xml` → 段落文本。
 *
 * 只取 `<w:p>`（段落）内的 `<w:t>`，并显式处理换行/制表符，其余 Run 属性一律忽略——
 * 加粗、字号这些格式信息对「写小说时的文风参考」没有价值，反而会让同一句话因为
 * `<w:r>` 切分被拆散（这是手工正则提取最常见的 bug）。
 *
 * 段落之间用 `\n` 分隔，是为了让 downstream 的章节识别（按行）与 TXT 走同一条路径。
 */

import { asRefParseError, RefParseError } from '../errors';
import { readZip, type ZipReader } from '../zip';
import { xmlToText } from '../text';

const DOCUMENT_PART = 'word/document.xml';

export async function parseDocx(bytes: Uint8Array): Promise<string> {
  let zip: ZipReader;
  try {
    zip = await readZip(bytes);
  } catch (error) {
    throw asRefParseError(error, 'E_REF_ZIP_INVALID');
  }

  if (!zip.has(DOCUMENT_PART)) {
    throw new RefParseError(
      'E_REF_MISSING_PART',
      `docx 包内缺少 ${DOCUMENT_PART}（可能是 WPS 加密件或伪扩展名）`,
    );
  }

  const xml = await zip.text(DOCUMENT_PART);
  return extractDocxText(xml);
}

/** 导出以供单测直接喂 XML 片段（不必每次构造真实 zip）。 */
export function extractDocxText(xml: string): string {
  const paragraphs: string[] = [];
  const blockRe = /<w:p\b[\s\S]*?<\/w:p>|<w:p\b[^>]*\/>/g;
  let match: RegExpExecArray | null;

  for (;;) {
    match = blockRe.exec(xml);
    if (match === null) break;
    const block = match[0];
    if (/^\s*<w:p\b[^>]*\/>/.test(block)) {
      paragraphs.push('');
      continue;
    }
    const withBreaks = block
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<w:tab\b[^>]*\/>/g, '\t');
    const runs = [...withBreaks.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1] ?? '');
    paragraphs.push(xmlToText(runs.join('')));
  }

  // 一个 block 都没捞到时不要把 <w:t> 全塞成一行（那样整本会变成 1 段，章节识别全废）
  if (paragraphs.length === 0) {
    const anyText = xmlToText(xml);
    if (anyText.trim().length === 0) {
      throw new RefParseError('E_REF_EMPTY', 'docx 正文为空');
    }
    return anyText;
  }

  return paragraphs.join('\n');
}
