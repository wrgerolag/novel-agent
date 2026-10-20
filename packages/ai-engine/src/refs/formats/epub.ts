/**
 * EPUB 解析：`META-INF/container.xml` → OPF → spine 顺序 → 各 XHTML 正文。
 *
 * **必须按 spine 顺序**而不是 zip 条目顺序：很多 epub 的文件名是 `part001.xhtml` 这种
 * 看着就有序的名字，但内容顺序由 spine 决定（卷首彩页、附录常常插在中间）。
 * 顺序错了，章节识别出来的章数可能对，但第 30 章的内容其实是附录——这类错误在
 * 「章节数与金标准误差 ≤5%」这项验收上**测不出来**，所以这里必须做对。
 */

import { asRefParseError, RefParseError } from '../errors';
import { readZip, type ZipReader } from '../zip';
import { normalizeText, xmlToText } from '../text';

const CONTAINER_PART = 'META-INF/container.xml';

export async function parseEpub(bytes: Uint8Array): Promise<string> {
  let zip: ZipReader;
  try {
    zip = await readZip(bytes);
  } catch (error) {
    throw asRefParseError(error, 'E_REF_ZIP_INVALID');
  }

  if (!zip.has(CONTAINER_PART)) {
    throw new RefParseError('E_REF_MISSING_PART', `epub 缺少 ${CONTAINER_PART}（不是合法 EPUB）`);
  }

  const opfPath = findRootFile(await zip.text(CONTAINER_PART));
  if (opfPath === null) {
    throw new RefParseError('E_REF_MISSING_PART', 'container.xml 中没有 rootfile');
  }
  if (!zip.has(opfPath)) {
    throw new RefParseError('E_REF_MISSING_PART', `OPF 缺失：${opfPath}`);
  }

  const opf = await zip.text(opfPath);
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const { hrefs, spine } = parseOpf(opf);

  // spine 优先；spine 缺失（老 epub2 有时不规范）时退回 manifest 中的 xhtml 顺序
  const ordered =
    spine.length > 0
      ? spine.map((id) => hrefs.get(id)).filter((h): h is string => h !== undefined)
      : [...hrefs.values()];

  const chunks: string[] = [];
  for (const href of ordered) {
    const full = resolvePath(opfDir, href);
    if (!zip.has(full)) continue; // 个别 spine 指向封面图片，跳过即可，不该整本失败
    const raw = await zip.text(full);
    const text = extractXhtmlText(raw);
    if (text.trim().length > 0) chunks.push(text);
  }

  if (chunks.length === 0) {
    throw new RefParseError('E_REF_EMPTY', 'epub 中没有任何可读正文');
  }
  return normalizeText(chunks.join('\n\n'));
}

function findRootFile(containerXml: string): string | null {
  const match = /<rootfile[^>]*full-path\s*=\s*["']([^"']+)["']/i.exec(containerXml);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function parseOpf(opf: string): { hrefs: Map<string, string>; spine: string[] } {
  const hrefs = new Map<string, string>();
  const itemRe = /<item\b[^>]*>/g;
  for (const item of opf.match(itemRe) ?? []) {
    const id = /id\s*=\s*["']([^"']+)["']/i.exec(item)?.[1];
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(item)?.[1];
    const media = /media-type\s*=\s*["']([^"']+)["']/i.exec(item)?.[1] ?? '';
    if (id === undefined || href === undefined) continue;
    if (!/xhtml|xml|html|text/i.test(media)) continue;
    hrefs.set(id, decodeURIComponent(href));
  }
  const spine: string[] = [];
  const spineBlock = /<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opf)?.[1] ?? '';
  for (const ref of spineBlock.match(/<itemref\b[^>]*>/g) ?? []) {
    const idref = /idref\s*=\s*["']([^"']+)["']/i.exec(ref)?.[1];
    if (idref !== undefined) spine.push(idref);
  }
  return { hrefs, spine };
}

function resolvePath(dir: string, href: string): string {
  const clean = href.split('#')[0] ?? href;
  return dir.length === 0 ? clean : `${dir}/${clean}`;
}

/** XHTML → 纯文本：块级元素换行，`<br>` 换行，丢弃 script/style。 */
export function extractXhtmlText(xhtml: string): string {
  const stripped = xhtml
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');
  const withBreaks = stripped
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' ');
  return xmlToText(withBreaks)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}
