/**
 * 查资料适配器契约（FR-24；设计 §4）。
 *
 * 与 gateway/embedding 同一条缝：纯 HTTP、fetch seam 可替身（测试 0 真实网络）、
 * 只取搜索摘要不二次抓结果页（无 SSRF 面）。provider 标识复用 shared-types 的枚举，
 * 适配器接口本身叫 `ResearchSearcher`，避免与 `ResearchProvider`（字符串联合）撞名。
 */
'use strict';

import type { FetchStub } from '@novel/storage';
import type { ResearchProvider } from '@novel/shared-types';

/** 一条搜索结果（只含摘要，不含正文页）。 */
export interface ResearchSearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface ResearchSearcher {
  readonly provider: ResearchProvider;
  /** 取至多 limit 条摘要；零结果返回空数组（由编排层决定兜底/记 warning）。 */
  search(query: string, limit: number): Promise<readonly ResearchSearchHit[]>;
}

export interface ResearchSearchOptions {
  /** tavily 必填；bing/baidu 无 Key（忽略）。 */
  readonly apiKey?: string;
  readonly fetchStub?: FetchStub;
  /** 单查询超时，默认 RESEARCH_QUERY_TIMEOUT_MS（10s）。 */
  readonly timeoutMs?: number;
  /** 覆盖默认端点（测试/自建代理用）；bing/baidu 是搜索页根，tavily 是 API 根。 */
  readonly baseUrl?: string;
}