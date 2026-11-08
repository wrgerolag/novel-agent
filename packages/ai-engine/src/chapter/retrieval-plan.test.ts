/**
 * 检索规划（B 层）的纯逻辑回归锁。
 *
 * 这一层的价值全在「模型输出不可控时还能不能活」：围栏、裸数组、字符串条目、
 * 超量意图、书名简称、超时——每一种都必须是**降级**，而不是把异常抛进章节生成。
 */
import { describe, expect, it } from 'vitest';

import { createFakeGateway } from '../gateway/fake-provider';
import {
  buildRetrievalCatalogText,
  matchCatalogBook,
  parseRetrievalPlanText,
  planReferenceRetrieval,
  RETRIEVAL_PLAN_MAX_QUERIES,
  type RetrievalCatalogBook,
} from './retrieval-plan';

const BOOKS: RetrievalCatalogBook[] = [
  {
    refId: 'ref-a',
    title: '归塔',
    chapterTitles: ['第一章 雨夜', '第二章 古塔', '第三章 归途'],
  },
  { refId: 'ref-b', title: '簪记（修订版）', chapterTitles: ['第一章 当铺'] },
];

describe('parseRetrievalPlanText', () => {
  it('标准形状：关键词拼成检索串，书名原样带出', () => {
    const intents = parseRetrievalPlanText(
      JSON.stringify({
        queries: [
          { book: '归塔', keywords: ['雪夜', '渡口'], reason: '同类场面' },
          { book: '', keywords: '审讯 灯火', reason: '节奏' },
        ],
      }),
    );
    expect(intents).toHaveLength(2);
    expect(intents[0]).toMatchObject({ book: '归塔', query: '雪夜 渡口', reason: '同类场面' });
    expect(intents[0]?.terms).toEqual(['雪夜', '渡口']);
    // 空书名归一成 null（= 在所有参与的书里找），不是空字符串
    expect(intents[1]?.book).toBeNull();
    expect(intents[1]?.query).toBe('审讯 灯火');
  });

  it('容忍 Markdown 围栏与前后解释文字', () => {
    const text = [
      '好的，这是规划：',
      '```json',
      '{"queries":[{"book":"簪记","keywords":["当铺","算盘"]}]}',
      '```',
      '以上。',
    ].join('\n');
    const intents = parseRetrievalPlanText(text);
    expect(intents).toHaveLength(1);
    expect(intents[0]?.query).toBe('当铺 算盘');
  });

  it('条目直接是字符串、或外层是裸数组时也能读', () => {
    expect(parseRetrievalPlanText('{"queries":["雪夜 归途"]}')[0]?.query).toBe('雪夜 归途');
    expect(parseRetrievalPlanText('["雪夜 归途"]')[0]?.query).toBe('雪夜 归途');
    expect(parseRetrievalPlanText('{"intents":[{"query":"旧信"}]}')[0]?.query).toBe('旧信');
  });

  it('去重、丢弃空查询、截到上限', () => {
    const intents = parseRetrievalPlanText(
      JSON.stringify({
        queries: [
          { keywords: ['雪夜'] },
          { keywords: ['雪夜'] },
          { keywords: [] },
          { keywords: ['一'] },
          { keywords: ['二'] },
          { keywords: ['三'] },
          { keywords: ['四'] },
        ],
      }),
    );
    expect(intents).toHaveLength(RETRIEVAL_PLAN_MAX_QUERIES);
    expect(new Set(intents.map((item) => item.query)).size).toBe(RETRIEVAL_PLAN_MAX_QUERIES);
  });

  it('没有 JSON 时抛错（由调用方降级成 skipped）', () => {
    expect(() => parseRetrievalPlanText('我觉得不用查')).toThrow(/JSON/u);
    expect(() => parseRetrievalPlanText('{"note":"无"}')).toThrow(/queries/u);
  });
});

describe('matchCatalogBook', () => {
  it('全等 / 去书名号全等 / 唯一简称包含都能对上', () => {
    expect(matchCatalogBook(BOOKS, '归塔')?.refId).toBe('ref-a');
    expect(matchCatalogBook(BOOKS, '《归塔》')?.refId).toBe('ref-a');
    expect(matchCatalogBook(BOOKS, '簪记')?.refId).toBe('ref-b');
  });

  it('对不上或简称有歧义时返回 null（宁可不限定范围）', () => {
    expect(matchCatalogBook(BOOKS, '不存在的书')).toBeNull();
    expect(matchCatalogBook(BOOKS, '')).toBeNull();
    expect(matchCatalogBook(BOOKS, null)).toBeNull();
    expect(
      matchCatalogBook(
        [
          { refId: 'a', title: '雪中行', chapterTitles: [] },
          { refId: 'b', title: '雪中行 外传', chapterTitles: [] },
        ],
        '雪中',
      ),
    ).toBeNull();
  });
});

describe('buildRetrievalCatalogText', () => {
  it('书名 + 章标题逐行列出', () => {
    const text = buildRetrievalCatalogText(BOOKS);
    expect(text).toContain('《归塔》');
    expect(text).toContain('- 第二章 古塔');
    expect(text).toContain('《簪记（修订版）》');
  });

  it('章标题过多时均匀抽样并说明剩余章数（不把前 40 章当全书）', () => {
    const many: RetrievalCatalogBook[] = [
      {
        refId: 'r',
        title: '长书',
        chapterTitles: Array.from({ length: 100 }, (_unused, index) => `第${String(index + 1)}章`),
      },
    ];
    const text = buildRetrievalCatalogText(many);
    expect(text).toContain('另有 60 章未列出');
    expect(text).toContain('第1章');
    expect(text).toContain('第100章');
  });
});

describe('planReferenceRetrieval', () => {
  it('正常返回：intents 与 usage 都带出', async () => {
    const gateway = createFakeGateway(
      [{ text: '{"queries":[{"book":"归塔","keywords":["雪夜"]}]}', tokensIn: 120, tokensOut: 30 }],
      { model: 'planner-fake', provider: 'fake' },
    );
    const result = await planReferenceRetrieval({ gateway, outline: '沈砚夜访古塔', books: BOOKS });
    expect(result.status).toBe('completed');
    expect(result.intents).toHaveLength(1);
    expect(result.usage).toMatchObject({ tokensIn: 120, tokensOut: 30 });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('坏 JSON → skipped / E_PLAN_INVALID，绝不抛错', async () => {
    const gateway = createFakeGateway([{ text: '这次我不打算给 JSON' }], {
      model: 'planner-fake',
      provider: 'fake',
    });
    const result = await planReferenceRetrieval({ gateway, outline: '夜访', books: BOOKS });
    expect(result.status).toBe('skipped');
    expect(result.errorCode).toBe('E_PLAN_INVALID');
    expect(result.intents).toEqual([]);
  });

  it('模型自己说「不用查」→ completed 但 intents 为空 + E_PLAN_EMPTY 留痕', async () => {
    const gateway = createFakeGateway([{ text: '{"queries":[]}' }], {
      model: 'planner-fake',
      provider: 'fake',
    });
    const result = await planReferenceRetrieval({ gateway, outline: '夜访', books: BOOKS });
    expect(result.status).toBe('completed');
    expect(result.intents).toEqual([]);
    expect(result.errorCode).toBe('E_PLAN_EMPTY');
  });

  it('目录为空 / 章纲为空时根本不发请求', async () => {
    let called = 0;
    const gateway = {
      provider: 'spy',
      model: 'spy',
      streamChat: () => {
        called += 1;
        return Promise.reject(new Error('不该被调用'));
      },
    };
    const empty = await planReferenceRetrieval({ gateway, outline: '夜访', books: [] });
    const noOutline = await planReferenceRetrieval({ gateway, outline: '  ', books: BOOKS });
    expect(empty.errorCode).toBe('E_PLAN_EMPTY');
    expect(noOutline.errorCode).toBe('E_PLAN_EMPTY');
    expect(called).toBe(0);
  });

  it('超时 → skipped（把生成从旁路调用里捞出来）', async () => {
    const gateway = {
      provider: 'slow',
      model: 'slow',
      streamChat: () =>
        new Promise<never>(() => {
          /* 永不返回 */
        }),
    };
    const result = await planReferenceRetrieval({
      gateway,
      outline: '夜访',
      books: BOOKS,
      timeoutMs: 10,
    });
    expect(result.status).toBe('skipped');
    expect(result.detail).toContain('超时');
  });
});
