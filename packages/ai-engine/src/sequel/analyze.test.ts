/**
 * 续写分析的纯函数与分批调用口径（批次 B）。
 *
 * 重点钉三类"错了不报错、但会把错账带进后续每一章"的行为：
 * ① 章号不能由模型说了算——线索的 `setChapterNo` 落在本批区间外一律置 null；
 * ② 增量账本必须合并且"人物只留最后状态"——否则 200 章跑完会有 8 个版本的同一个人；
 * ③ 单批坏 JSON 不能拖垮整本——记一条 failed 收据，继续下一批。
 */
import { describe, expect, it } from 'vitest';

import type { ChatGateway } from '../gateway/types';
import {
  EMPTY_RECAP,
  SEQUEL_SUMMARY_MAX_CHARS,
  SEQUEL_THREADS_BATCH_CHAPTERS,
  analyzeSequelThreads,
  buildSequelRecap,
  chunkChapters,
  dedupeThreads,
  formatSummaryBlock,
  mergeRecap,
  parseSequelRecapOutput,
  parseSequelThreadsOutput,
  renderRecap,
  splitFactChapterNo,
  type ChapterSummary,
  type SequelRecap,
} from './analyze';

function summaries(count: number): ChapterSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    chapterNo: index + 1,
    summary: `第${String(index + 1)}章发生了对应的事`,
  }));
}

function fakeGateway(responder: (callIndex: number) => string | Error): ChatGateway {
  let calls = 0;
  return {
    provider: 'fake',
    model: 'fake-sequel',
    async streamChat() {
      const index = calls;
      calls += 1;
      const outcome = responder(index);
      if (outcome instanceof Error) throw outcome;
      return {
        text: outcome,
        usage: { tokensIn: 100, tokensOut: 40 },
        finishReason: 'stop',
        model: 'fake-sequel',
        ttftMs: 1,
        durationMs: 2,
      };
    },
  };
}

describe('① 梗概清单与分批', () => {
  it('每条一行、超长截到上限', () => {
    const block = formatSummaryBlock([
      { chapterNo: 1, summary: '短' },
      { chapterNo: 2, summary: '长'.repeat(SEQUEL_SUMMARY_MAX_CHARS + 50) },
    ]);
    expect(block.split('\n')).toHaveLength(2);
    expect(block).toContain('第1章：短');
    expect(block.split('\n')[1]).toHaveLength(`第2章：`.length + SEQUEL_SUMMARY_MAX_CHARS + 1);
  });

  it('把换行折成一行（模型给的梗概常带小标题回车，不折就会把一批撑成两倍长）', () => {
    expect(formatSummaryBlock([{ chapterNo: 3, summary: '第一行\n第二行' }])).toBe('第3章：第一行 第二行');
  });

  it('分批大小与尾批', () => {
    const batches = chunkChapters(summaries(25), SEQUEL_THREADS_BATCH_CHAPTERS);
    expect(batches.map((batch) => batch.length)).toEqual([12, 12, 1]);
    expect(chunkChapters([], 5)).toEqual([]);
    expect(chunkChapters(summaries(3), 0)).toHaveLength(3);
  });
});

describe('② 线索解析：模型不许造章号', () => {
  const range = { from: 13, to: 24 };

  it('区间内的章号保留，区间外（含 0/负数/别的书的前几章）一律 null', () => {
    const threads = parseSequelThreadsOutput(
      JSON.stringify({
        threads: [
          { label: '灯笼上刻的字没解释', setChapterNo: 15, note: '第15章出现' },
          { label: '第七封信没拆开', setChapterNo: 3, note: null },
          { label: '渡口灯自亮', setChapterNo: 99 },
          { label: '没有章号的一条', setChapterNo: 'x' },
        ],
      }),
      range,
    );
    expect(threads.map((item) => item.setChapterNo)).toEqual([15, null, null, null]);
  });

  it('同一句坑（只差空格/大小写）只留一条，空 label 丢弃', () => {
    const threads = parseSequelThreadsOutput(
      JSON.stringify({
        threads: [
          { label: '阿晚为何认识死者', setChapterNo: 13 },
          { label: ' 阿晚为何认识死者 ', setChapterNo: 14 },
          { label: '   ', setChapterNo: 14 },
        ],
      }),
      range,
    );
    expect(threads).toHaveLength(1);
  });

  it('容忍 Markdown 围栏与前后废话；坏 JSON 抛错、截断另报', () => {
    expect(parseSequelThreadsOutput('这是结果：\n```json\n{"threads":[]}\n```\n以上。', range)).toEqual([]);
    // P1-3 起统一抽取的报错更具体：括号未闭合说「不完整」，不再笼统说「不是 JSON 对象」。
    expect(() => parseSequelThreadsOutput('{"threads":', range)).toThrow(/不是合法 JSON|不是 JSON 对象|不完整/u);
    expect(() => parseSequelThreadsOutput('{"threads":[{"label":"a"', range, { finishReason: 'length' })).toThrow(
      /截断/u,
    );
  });

  it('跨批去重（章界重叠处同一坑被两批各扫到一次很常见）', () => {
    const merged = dedupeThreads([
      [
        { label: '坑一', setChapterNo: 1, note: null },
        { label: '坑二', setChapterNo: 2, note: null },
      ],
      [
        { label: '坑二 ', setChapterNo: 9, note: null },
        { label: '坑三', setChapterNo: null, note: null },
      ],
    ]);
    expect(merged.map((item) => item.label)).toEqual(['坑一', '坑二', '坑三']);
  });
});

describe('③ 前情账本：解析 + 增量合并', () => {
  it('「第12章：……」前缀解析成出处章号，正文里不再重复章号', () => {
    expect(splitFactChapterNo('第12章：沈砚死于渡口爆炸')).toEqual({
      chapterNo: 12,
      text: '沈砚死于渡口爆炸',
    });
    expect(splitFactChapterNo('第 3 章 ：结案为意外')).toEqual({ chapterNo: 3, text: '结案为意外' });
    expect(splitFactChapterNo('没有章号的一条事实')).toEqual({ chapterNo: null, text: '没有章号的一条事实' });
  });

  it('人物与问题按归一化文本去重；缺 name 或 state 的条目丢掉', () => {
    const recap = parseSequelRecapOutput(
      JSON.stringify({
        summary: '到第20章为止',
        facts: ['第1章：立了誓', '第1章：立了誓'],
        characters: [
          { name: '沈砚', role: '主角', state: '已死', lastChapterNo: 20 },
          { name: '阿晚', role: '', state: '', lastChapterNo: 18 },
          { name: '', role: null, state: '没名字' },
        ],
        openQuestions: ['第七封信呢', '第七封信呢 '],
      }),
      { from: 1, to: 20 },
    );
    expect(recap.facts).toHaveLength(1);
    expect(recap.characters.map((item) => item.name)).toEqual(['沈砚']);
    expect(recap.openQuestions).toHaveLength(1);
    expect(recap.throughChapterNo).toBe(20);
  });

  it('合并：事实取并集、人物只留最后一批的状态、概述取新的（空的才回退旧的）', () => {
    const previous: SequelRecap = {
      summary: '旧概述',
      facts: [{ chapterNo: 1, event: '立了誓' }],
      characters: [{ name: '沈砚', role: '主角', state: '在渡口', lastChapterNo: 10 }],
      openQuestions: ['灯为何灭'],
      throughChapterNo: 20,
    };
    const merged = mergeRecap(previous, {
      summary: '',
      facts: [{ chapterNo: 1, event: '立了誓' }, { chapterNo: 25, event: '警方结案' }],
      characters: [{ name: '沈砚', role: '主角', state: '已死', lastChapterNo: 45 }],
      openQuestions: ['灯为何灭', '第七封信'],
      throughChapterNo: 45,
    });
    expect(merged.summary).toBe('旧概述');
    expect(merged.facts).toHaveLength(2);
    expect(merged.characters[0]?.state).toBe('已死');
    expect(merged.openQuestions).toEqual(['灯为何灭', '第七封信']);
    expect(merged.throughChapterNo).toBe(45);
    expect(mergeRecap(null, merged)).toBe(merged);
  });

  it('空账本渲染成「尚无账本」，不让模型对着空串自由发挥', () => {
    expect(renderRecap(null)).toContain('尚无账本');
    expect(renderRecap(EMPTY_RECAP)).toContain('尚无账本');
    expect(renderRecap({ ...EMPTY_RECAP, summary: '有内容了' })).toContain('概述：有内容了');
  });
});

describe('④ 分批调用：失败隔离与取消', () => {
  const template = '《{{workTitle}}》第{{rangeFrom}}–{{rangeTo}}章 批次{{batchNo}}/{{batchCount}}\n{{summaries}}';

  it('第二批坏 JSON：第一批照样收，第二批留 failed 收据，整批不抛错', async () => {
    const gateway = fakeGateway((index) =>
      index === 0 ? '{"threads":[{"label":"坑一","setChapterNo":2}]}' : '我不输出 JSON',
    );
    const result = await analyzeSequelThreads({
      gateway,
      maxTokens: 512,
      temperature: 0.2,
      workTitle: '夜航船',
      existingChapterCount: 24,
      template,
      summaries: summaries(24),
      batchSize: 12,
    });
    expect(result.threads.map((item) => item.label)).toEqual(['坑一']);
    expect(result.receipts.map((item) => item.status)).toEqual(['done', 'failed']);
    expect(result.receipts[1]?.errorCode).not.toBeNull();
  });

  it('账本按批累积，并在每批完成后回调（中途失败也能保住已拿到的账本）', async () => {
    const seen: number[] = [];
    const gateway = fakeGateway(
      (index) =>
        `{"summary":"到第${String((index + 1) * 12)}章","facts":["第${String(index + 1)}章：事实${String(index + 1)}"],"characters":[{"name":"沈砚","role":"主角","state":"第${String(index + 1)}批状态","lastChapterNo":12}],"openQuestions":[]}`,
    );
    const result = await buildSequelRecap({
      gateway,
      maxTokens: 512,
      temperature: 0.2,
      workTitle: '夜航船',
      existingChapterCount: 24,
      template,
      summaries: summaries(24),
      previous: null,
      batchSize: 12,
      onBatch: async (recap) => {
        seen.push(recap.facts.length);
      },
    });
    expect(result.recap.facts).toHaveLength(2);
    expect(result.recap.characters[0]?.state).toBe('第2批状态');
    expect(result.recap.throughChapterNo).toBe(24);
    expect(seen).toEqual([1, 2]);
  });

  it('取消：立刻返回已拿到的部分，不把剩下的批次跑完', async () => {
    let calls = 0;
    const gateway = fakeGateway(() => {
      calls += 1;
      return '{"threads":[{"label":"坑","setChapterNo":1}]}';
    });
    const result = await analyzeSequelThreads({
      gateway,
      maxTokens: 512,
      temperature: 0.2,
      workTitle: '夜航船',
      existingChapterCount: 60,
      template,
      summaries: summaries(60),
      batchSize: 12,
      isAborted: async () => calls >= 1,
    });
    expect(result.aborted).toBe(true);
    expect(result.receipts).toHaveLength(1);
    expect(calls).toBe(1);
  });
});
