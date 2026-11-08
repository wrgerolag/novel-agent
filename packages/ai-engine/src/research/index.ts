/**
 * 查资料适配器装配（FR-24；设计 §4）。按 provider 选适配器，三者共用 fetch seam 与超时口径。
 * 编排层（server）负责「bing 失败 → baidu 兜底」与计量，适配器本身只做单查询纯 HTTP。
 */
'use strict';

import type { ResearchProvider } from '@novel/shared-types';
import { createBaiduHtmlSearcher } from './baidu-html';
import { createBingHtmlSearcher } from './bing-html';
import { createTavilySearcher } from './tavily';
import type { ResearchSearchOptions, ResearchSearcher } from './types';

export function createResearchSearcher(
  provider: ResearchProvider,
  options: ResearchSearchOptions = {},
): ResearchSearcher {
  switch (provider) {
    case 'bing-html':
      return createBingHtmlSearcher(options);
    case 'baidu-html':
      return createBaiduHtmlSearcher(options);
    case 'tavily':
      return createTavilySearcher(options);
  }
}

export { createBingHtmlSearcher, parseBingResults } from './bing-html';
export { createBaiduHtmlSearcher, isBaiduAdBlock, parseBaiduResults } from './baidu-html';
export { createTavilySearcher, parseTavilyResults } from './tavily';
export { createFakeResearchSearcher, type FakeResearchSearcher } from './fake';
export { containerText, decodeEntities, firstAnchor, splitBlocks, stripTags } from './html';
export type { HtmlAnchor } from './html';
export type { ResearchSearchHit, ResearchSearchOptions, ResearchSearcher } from './types';