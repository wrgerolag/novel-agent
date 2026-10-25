/**
 * 参考书召回的纯函数口径（架构 §8.1 第一层 + 组装器 max-count 对齐）。
 *
 * 只测「不需要库」的部分：查询拼装、命中合并、上限对齐。
 * 端到端（真库三路检索 + 进请求体）在 `ref-recall.integration.test.ts`。
 */
import { describe, expect, it } from 'vitest';
import type { HybridHit } from '@novel/ai-engine';

import {
  buildReferenceQuery,
  COARSE_CHAPTER_LIMIT,
  COARSE_FALLBACK_MIN_HITS,
  mergeHits,
  outlineRecallTerms,
  RECALL_TERMS_MAX,
  REFERENCE_MAX_ITEMS,
  REFERENCE_QUERY_MAX_CHARS,
  recallReferencesForChapter,
  rerankHits,
} from './ref-recall';

function hit(chunkId: string, score: number, body = `正文-${chunkId}`): HybridHit {
  return {
    chunkId,
    refId: 'ref-1',
    chapterId: 'ch-1',
    chunkIdx: 0,
    chapterIdx: 0,
    chapterTitle: '第一章',
    body,
    score,
    routes: ['trigram'],
    boosted: false,
    ranks: {},
  };
}

describe('buildReferenceQuery', () => {
  it('章纲为空 → 不拼查询（调用方据此跳过检索）', () => {
    expect(buildReferenceQuery({ outline: '   ' })).toBe('');
  });

  it('只给章纲时按原样返回（去首尾空白）', () => {
    expect(buildReferenceQuery({ outline: ' 第 3 章 归雁塔\n事件：["入塔"] ' })).toBe(
      '第 3 章 归雁塔\n事件：["入塔"]',
    );
  });

  it('摘要按顺序追加，并以换行分隔', () => {
    const query = buildReferenceQuery({
      outline: '第 1 章 雨夜',
      summaries: ['第 1 章摘要：沈砚等人。', '第 2 章摘要：老周送信。'],
    });
    expect(query).toBe('第 1 章 雨夜\n第 1 章摘要：沈砚等人。\n第 2 章摘要：老周送信。');
  });

  it('总长截到上限，超长摘要不会把章纲挤出查询', () => {
    const query = buildReferenceQuery({
      outline: '塔',
      summaries: ['长'.repeat(REFERENCE_QUERY_MAX_CHARS + 200)],
      maxChars: REFERENCE_QUERY_MAX_CHARS,
    });
    expect(query).toHaveLength(REFERENCE_QUERY_MAX_CHARS);
    expect(query.startsWith('塔')).toBe(true);
  });

  it('跳过多章场景下的空摘要条目', () => {
    expect(buildReferenceQuery({ outline: 'A', summaries: ['', '   ', 'B'] })).toBe('A\nB');
  });
});

describe('mergeHits', () => {
  it('按 chunkId 去重，保留先出现的条目', () => {
    const merged = mergeHits([hit('a', 0.9)], [hit('a', 0.1), hit('b', 0.5)]);
    expect(merged.map((item) => item.chunkId)).toEqual(['a', 'b']);
    expect(merged.find((item) => item.chunkId === 'a')?.score).toBe(0.9);
  });

  it('合并后按相关度降序（粗召回窄集不会排在全量命中之前）', () => {
    const merged = mergeHits([hit('a', 0.2), hit('b', 0.3)], [hit('c', 0.95)]);
    expect(merged.map((item) => item.chunkId)).toEqual(['c', 'b', 'a']);
  });

  it('两个空集不产生条目', () => {
    expect(mergeHits([], [])).toEqual([]);
  });
});

describe('outlineRecallTerms', () => {
  it('取标题/钩子/事件/出场人物，去空去重', () => {
    expect(
      outlineRecallTerms({
        title: '古塔',
        hook: '塔门开启',
        events: ['沈砚入塔', '  ', '沈砚入塔'],
        characters: ['归雁塔'],
      }),
    ).toEqual(['古塔', '塔门开启', '沈砚入塔', '归雁塔']);
  });

  it('events 不是数组（脏 JSON）时按单值处理，非字符串条目忽略', () => {
    expect(outlineRecallTerms({ title: '塔', events: '一句话事件', characters: [1, null] })).toEqual([
      '塔',
      '一句话事件',
    ]);
  });

  it('章纲缺失时返回空数组（调用方退回整串匹配，不报错）', () => {
    expect(outlineRecallTerms({})).toEqual([]);
  });

  it('词项数封顶，超长章纲不会把粗召回变成全表扫描', () => {
    const terms = outlineRecallTerms({
      title: '塔',
      events: Array.from({ length: 40 }, (_unused, index) => `事件${String(index)}`),
    });
    expect(terms.length).toBe(RECALL_TERMS_MAX);
  });
});

describe('口径常量', () => {
  it('参考书段上限 = 组装器 max-count（取多了会被裁，白烧检索）', () => {
    expect(REFERENCE_MAX_ITEMS).toBe(12);
    expect(COARSE_CHAPTER_LIMIT).toBe(10);
    expect(COARSE_FALLBACK_MIN_HITS).toBe(3);
  });
});

describe('recallReferencesForChapter 的前置短路', () => {
  it('PG 不可用（pool=null）直接空返回，不去碰检索', async () => {
    const outcome = await recallReferencesForChapter(
      { pool: null, embedding: null },
      { refIds: ['r1'], workId: 'w1', outline: '第 1 章' },
    );
    expect(outcome.passages).toEqual([]);
    expect(outcome.note).toBeNull();
  });

  it('章纲为空时空返回', async () => {
    const outcome = await recallReferencesForChapter(
      { pool: {} as never, embedding: null },
      { refIds: ['r1'], workId: 'w1', outline: '  ' },
    );
    expect(outcome.passages).toEqual([]);
  });
});

describe('rerankHits（重排层的三个边界）', () => {
  const base = [hit('a', 0.9), hit('b', 0.8), hit('c', 0.7)];

  it('按 cross-encoder 分数重排：原本排最后的可以被提到第一', async () => {
    const provider = {
      name: 'fake',
      model: 'fake',
      rerank: async () => [
        { index: 2, score: 0.95 },
        { index: 0, score: 0.4 },
        { index: 1, score: 0.1 },
      ],
    };
    const ranked = await rerankHits(provider, '归雁塔', base, 3);
    expect(ranked.map((item) => item.chunkId)).toEqual(['c', 'a', 'b']);
  });

  it('服务只回 top_n 时，未打分的条目保留原顺序排在后面（不丢候选）', async () => {
    const provider = {
      name: 'fake',
      model: 'fake',
      rerank: async () => [{ index: 1, score: 0.9 }],
    };
    const ranked = await rerankHits(provider, 'q', base, 1);
    expect(ranked.map((item) => item.chunkId)).toEqual(['b', 'a', 'c']);
  });

  it('同分按原下标稳定排序（不因排序实现细节抖动）', async () => {
    const provider = {
      name: 'fake',
      model: 'fake',
      rerank: async () => [
        { index: 2, score: 0.5 },
        { index: 0, score: 0.5 },
        { index: 1, score: 0.5 },
      ],
    };
    const ranked = await rerankHits(provider, 'q', base, 3);
    expect(ranked.map((item) => item.chunkId)).toEqual(['a', 'b', 'c']);
  });

  it('候选 ≤1 时直接返回，不打服务', async () => {
    let called = 0;
    const provider = {
      name: 'fake',
      model: 'fake',
      rerank: async () => {
        called += 1;
        return [];
      },
    };
    expect((await rerankHits(provider, 'q', [hit('a', 0.1)], 1)).length).toBe(1);
    expect(called).toBe(0);
  });
});
