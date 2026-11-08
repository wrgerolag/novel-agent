/**
 * Tavily 有 Key 适配器（可选增强；设计 §1.4）。配置后优先使用，失败**不回落 scraping**
 * （稳定档语义：用户选了付费档就要它的确定性，悄悄降级到抓页面会让结果质量不可预期）。
 * 协议：POST {base}/search，响应 `results[]{title,url,content}`，snippet 取 content。
 */
'use strict';

import { realFetchStub, seam, type FetchStub } from '@novel/storage';
import { RESEARCH_QUERY_TIMEOUT_MS, type ResearchProvider } from '@novel/shared-types';
import { assertAsciiConfig } from '../gateway/ascii-guard';
import { ModelGatewayError } from '../gateway/errors';
import { researchFetchJson } from './http';
import type { ResearchSearchHit, ResearchSearchOptions, ResearchSearcher } from './types';

interface TavilyResultItem {
  readonly title?: string;
  readonly url?: string;
  readonly content?: string;
}

interface TavilyResponse {
  readonly results?: readonly TavilyResultItem[];
}

export function parseTavilyResults(payload: TavilyResponse, limit: number): ResearchSearchHit[] {
  const results = Array.isArray(payload.results) ? payload.results : [];
  const hits: ResearchSearchHit[] = [];
  for (const item of results) {
    if (hits.length >= limit) break;
    const url = (item.url ?? '').trim();
    const title = (item.title ?? '').trim();
    if (url === '' || title === '') continue;
    hits.push({ title, url, snippet: (item.content ?? '').trim() });
  }
  return hits;
}

export function createTavilySearcher(options: ResearchSearchOptions = {}): ResearchSearcher {
  const fetchImpl = options.fetchStub ?? seam<FetchStub>('fetch', realFetchStub);
  const timeoutMs = options.timeoutMs ?? RESEARCH_QUERY_TIMEOUT_MS;
  const base = (options.baseUrl ?? 'https://api.tavily.com').replace(/\/+$/, '');
  const apiKey = (options.apiKey ?? '').trim();
  const provider: ResearchProvider = 'tavily';

  return {
    provider,
    async search(query, limit) {
      if (apiKey === '') {
        throw new ModelGatewayError('E_KEY_INVALID', 'Tavily 需要配置 Key（设置页「查资料辅助」卡片）');
      }
      assertAsciiConfig('Key', apiKey);
      const payload = await researchFetchJson<TavilyResponse>(fetchImpl, timeoutMs, `${base}/search`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query,
          max_results: Math.max(1, limit),
          search_depth: 'basic',
          include_answer: false,
        }),
      });
      return parseTavilyResults(payload, limit);
    },
  };
}