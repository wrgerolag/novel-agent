/**
 * Bing 无 Key 适配器（默认；设计 §1.4）。抓公开搜索结果页，解析 `li.b_algo` 有机结果。
 * 只取标题/链接/摘要，不二次 fetch 结果页。结构变化时返回空数组，由编排层走 baidu 兜底。
 */
'use strict';

import { realFetchStub, seam, type FetchStub } from '@novel/storage';
import { RESEARCH_QUERY_TIMEOUT_MS, type ResearchProvider } from '@novel/shared-types';
import { containerText, firstAnchor, splitBlocks, stripTags } from './html';
import { researchFetchText } from './http';
import type { ResearchSearchHit, ResearchSearchOptions, ResearchSearcher } from './types';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const ALGO_BLOCK = '<li\\b[^>]*class="[^"]*\\bb_algo\\b[^"]*"[^>]*>';
const SNIPPET_CONTAINERS = [
  '<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>([\\s\\S]*?)</div>',
  '<p[^>]*>([\\s\\S]*?)</p>',
];

export function parseBingResults(html: string, limit: number): ResearchSearchHit[] {
  const hits: ResearchSearchHit[] = [];
  for (const block of splitBlocks(html, ALGO_BLOCK)) {
    if (hits.length >= limit) break;
    const anchor = firstAnchor(block);
    if (anchor === null) continue;
    const snippet = containerText(block, SNIPPET_CONTAINERS) || stripTags(block).slice(0, 300);
    hits.push({ title: anchor.text, url: anchor.href, snippet });
  }
  return hits;
}

export function createBingHtmlSearcher(options: ResearchSearchOptions = {}): ResearchSearcher {
  const fetchImpl = options.fetchStub ?? seam<FetchStub>('fetch', realFetchStub);
  const timeoutMs = options.timeoutMs ?? RESEARCH_QUERY_TIMEOUT_MS;
  const base = (options.baseUrl ?? 'https://www.bing.com').replace(/\/+$/, '');
  const provider: ResearchProvider = 'bing-html';

  return {
    provider,
    async search(query, limit) {
      const url = `${base}/search?q=${encodeURIComponent(query)}&count=${String(Math.max(1, limit))}`;
      const html = await researchFetchText(fetchImpl, timeoutMs, url, {
        'user-agent': BROWSER_UA,
        accept: 'text/html',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      });
      return parseBingResults(html, limit);
    },
  };
}