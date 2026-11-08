/**
 * 确定性假搜索适配器（NOVEL_FAKE_MODEL=1 冒烟/离线自测用）：0 网络、每查询固定两条摘要。
 * URL 按「查询 + 序号」唯一，跨查询去重与简报 sourceIdx 引用在假数据下同样成立。
 */
'use strict';

import type { ResearchProvider } from '@novel/shared-types';
import type { ResearchSearchHit, ResearchSearcher } from './types';

export interface FakeResearchSearcher extends ResearchSearcher {
  calls(): number;
}

export function createFakeResearchSearcher(provider: ResearchProvider): FakeResearchSearcher {
  let calls = 0;
  return {
    provider,
    calls: () => calls,
    async search(query, limit) {
      calls += 1;
      const hits: ResearchSearchHit[] = [];
      const count = Math.min(Math.max(limit, 0), 2);
      for (let i = 0; i < count; i += 1) {
        hits.push({
          title: `「${query}」核实资料 ${String(i + 1)}`,
          url: `https://research.example/${encodeURIComponent(query)}/${String(i + 1)}`,
          snippet: `关于「${query}」的公开摘要：该现实细节有据可查，可用于写前核实设定。`,
        });
      }
      return hits;
    },
  };
}