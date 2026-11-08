/**
 * 百度无 Key 适配器（bing 失败时的兜底；设计 §1.4）。
 *
 * 唯一的过滤是**广告位**（用户裁决：除广告过滤外不做任何内容审查）：
 * 认 `data-tuiguang` 属性、推广 class、以及整段文本就是「广告」的标记元素。
 * 刻意不靠「摘要里出现广告二字」判定——那会误伤讲广告业的有机结果，属内容审查而非去广告。
 */
'use strict';

import { realFetchStub, seam, type FetchStub } from '@novel/storage';
import { RESEARCH_QUERY_TIMEOUT_MS, type ResearchProvider } from '@novel/shared-types';
import { containerText, firstAnchor, splitBlocks, stripTags } from './html';
import { researchFetchText } from './http';
import type { ResearchSearchHit, ResearchSearchOptions, ResearchSearcher } from './types';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const RESULT_BLOCK = '<div\\b[^>]*class="[^"]*\\b(?:result|c-container)\\b[^"]*"[^>]*>';
const SNIPPET_CONTAINERS = [
  '<div[^>]*class="[^"]*c-abstract[^"]*"[^>]*>([\\s\\S]*?)</div>',
  '<span[^>]*class="[^"]*content-right[^"]*"[^>]*>([\\s\\S]*?)</span>',
  '<div[^>]*class="[^"]*c-span-last[^"]*"[^>]*>([\\s\\S]*?)</div>',
  '<p[^>]*>([\\s\\S]*?)</p>',
];

/** 广告位标记（精确匹配推广属性/类/标签，不做语义审查）。 */
export function isBaiduAdBlock(block: string): boolean {
  if (/\bdata-tuiguang\b/i.test(block)) return true;
  if (/class="[^"]*(?:ec_tuiguang|ec-tuiguang|c-icon-ad|ad-icon)[^"]*"/i.test(block)) return true;
  return /<(?:span|a|i|em|div)[^>]*>\s*广告\s*<\/(?:span|a|i|em|div)>/i.test(block);
}

export function parseBaiduResults(html: string, limit: number): ResearchSearchHit[] {
  const hits: ResearchSearchHit[] = [];
  for (const block of splitBlocks(html, RESULT_BLOCK)) {
    if (hits.length >= limit) break;
    if (isBaiduAdBlock(block)) continue;
    const anchor = firstAnchor(block);
    if (anchor === null) continue;
    const snippet = containerText(block, SNIPPET_CONTAINERS) || stripTags(block).slice(0, 300);
    hits.push({ title: anchor.text, url: anchor.href, snippet });
  }
  return hits;
}

export function createBaiduHtmlSearcher(options: ResearchSearchOptions = {}): ResearchSearcher {
  const fetchImpl = options.fetchStub ?? seam<FetchStub>('fetch', realFetchStub);
  const timeoutMs = options.timeoutMs ?? RESEARCH_QUERY_TIMEOUT_MS;
  const base = (options.baseUrl ?? 'https://www.baidu.com').replace(/\/+$/, '');
  const provider: ResearchProvider = 'baidu-html';

  return {
    provider,
    async search(query, limit) {
      const url = `${base}/s?wd=${encodeURIComponent(query)}&rn=${String(Math.max(1, limit))}`;
      const html = await researchFetchText(fetchImpl, timeoutMs, url, {
        'user-agent': BROWSER_UA,
        accept: 'text/html',
        'accept-language': 'zh-CN,zh;q=0.9',
      });
      return parseBaiduResults(html, limit);
    },
  };
}