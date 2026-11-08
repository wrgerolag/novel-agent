/**
 * 搜索结果页的轻量 HTML 解析（bing/baidu 共用）。
 *
 * 为什么不引 cheerio/jsdom：适配器是 best-effort scraping（设计 §1.3 已承认会随反爬失效），
 * 只需「按结果块切 → 取首个标题锚 → 取摘要容器」三步，正则足够且零额外依赖、可纯单测。
 * 解析失败/结构变化时返回空数组，由编排层走兜底，不在这里抛错。
 */
'use strict';

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

/** 解码常见命名/数字实体（搜索摘要里 &amp; &#39; 极常见）。 */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

/** 去脚本/样式/标签 → 解码实体 → 折叠空白。 */
export function stripTags(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
  return decodeEntities(withoutBlocks.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export interface HtmlAnchor {
  readonly href: string;
  readonly text: string;
}

/** 取块内首个带 href 的锚（标题链接）；href 为空或 javascript: 一律不要。 */
export function firstAnchor(block: string): HtmlAnchor | null {
  const re = /<a\b[^>]*\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const href = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '').trim();
    if (href === '' || /^javascript:/i.test(href)) continue;
    const text = stripTags(match[5] ?? '');
    if (text === '') continue;
    return { href, text };
  }
  return null;
}

/**
 * 按「结果块起始标签」把整页切成块：每块从自己的起始标签到下一个起始标签之前。
 * 这样天然容纳块内嵌套 div/li（不必匹配闭合标签），起始标签上的广告属性也落在块内。
 */
export function splitBlocks(html: string, startTagSource: string): string[] {
  const re = new RegExp(startTagSource, 'gi');
  const blocks: string[] = [];
  let last = -1;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (last >= 0) blocks.push(html.slice(last, match.index));
    last = match.index;
  }
  if (last >= 0) blocks.push(html.slice(last));
  return blocks;
}

/** 依次尝试若干摘要容器正则，取第一个命中的纯文本；都没有返回空串。 */
export function containerText(block: string, containerSources: readonly string[]): string {
  for (const source of containerSources) {
    const match = new RegExp(source, 'i').exec(block);
    if (match?.[1] !== undefined) {
      const text = stripTags(match[1]);
      if (text !== '') return text;
    }
  }
  return '';
}