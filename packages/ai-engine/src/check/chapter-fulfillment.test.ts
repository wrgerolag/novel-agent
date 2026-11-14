import { describe, expect, it } from 'vitest';

import { buildCarryoverBlock, checkChapterFulfillment, keyTerms } from './chapter-fulfillment';

const BODY = [
  '雨停在傍晚。林昭把父亲留下的那本账册摊在桌上，一页一页翻过去，指尖在最后一行停住。',
  '那笔银子记在十三年前，签押的人不是师父，而是大师兄。他把账册合上，又打开，反复看了三遍。',
  '“你早就知道？”他问。',
  '老周没有回答，只是把灯芯剪短了一截，屋里暗下来，墙上的影子矮了半寸。',
  '林昭站起来，把账册塞进怀里，说明天一早他就下山，谁也别拦。',
].join('\n\n');

// 真实章节在 3000 字以上；这里重复三段把样本撑过 500 字的判定门槛，
// 内容重复不影响关键词命中与人物动作判定。
const LONG = [BODY, BODY, BODY].join('\n\n');

describe('C4 本章兑现检查', () => {
  it('章纲信息增量与钩子都落地 → fulfilled', () => {
    const result = checkChapterFulfillment({
      body: LONG,
      infoGain: '林昭发现账册上的签押人是大师兄',
      hook: '林昭决定天一亮就下山',
      characterNames: ['林昭', '老周'],
    });
    expect(result.status).toBe('fulfilled');
    expect(result.infoGain?.hit).toBe(true);
    expect(result.hook?.hit).toBe(true);
  });

  it('信息增量没写出来 → 不是 fulfilled，并说清缺什么', () => {
    const result = checkChapterFulfillment({
      body: LONG,
      infoGain: '林昭得知母亲仍然活着，被关在城南的宅子里',
      hook: '林昭决定天一亮就下山',
      characterNames: ['林昭'],
    });
    expect(result.status).not.toBe('fulfilled');
    expect(result.infoGain?.hit).toBe(false);
    expect(result.reasons.some((reason) => reason.includes('信息增量没落地'))).toBe(true);
  });

  it('章纲事件全没出现 → stalled', () => {
    const result = checkChapterFulfillment({
      body: LONG,
      events: ['码头起火', '沈鸦杀了守夜人', '船队连夜离港'],
      infoGain: '林昭得知母亲仍然活着，被关在城南的宅子里',
      hook: '有人在门外敲门',
      characterNames: ['林昭', '老周'],
    });
    expect(result.status).toBe('stalled');
    expect(result.missingEvents).toHaveLength(3);
  });

  it('只出场不说话也不动手的人物不算推进', () => {
    const result = checkChapterFulfillment({
      body: LONG,
      infoGain: '林昭发现账册上的签押人是大师兄',
      hook: '林昭决定天一亮就下山',
      characterNames: ['林昭', '老周', '沈鸦'],
    });
    const shen = result.characters.find((item) => item.name === '沈鸦');
    expect(shen).toBeUndefined();
    expect(result.characters.find((item) => item.name === '林昭')?.moved).toBe(true);
  });

  it('正文太短直接判 stalled，不假装通过', () => {
    const result = checkChapterFulfillment({ body: '很短。', infoGain: '什么也没发生' });
    expect(result.status).toBe('stalled');
    expect(result.reasons[0]).toContain('不足 500 字');
  });

  it('关键词抽取滤掉停用词', () => {
    const terms = keyTerms('他们知道这个地方已经有一个人');
    expect(terms).not.toContain('他们');
    expect(terms).not.toContain('地方');
  });
});

describe('C4 闭环：前情兑现约束块', () => {
  it('stalled 且低分 → 产出硬约束块，带欠账与收尾禁令', () => {
    const block = buildCarryoverBlock([
      {
        chapterNo: 12,
        status: 'stalled',
        score: 0.21,
        missingEvents: ['柳如烟亲自为沈长生佩戴一枚玉制颈环，象征「藏品」契约确立。'],
        reasons: [
          '信息增量没落地：揭示、机制、摧毁、确立',
          '章末钩子没有兑现：之下、如何、运转、试探',
        ],
      },
    ]);
    expect(block).toContain('前情兑现约束');
    expect(block).toContain('第 12 章');
    expect(block).toContain('玉制颈环');
    expect(block).toContain('信息增量必须落在具体场景');
    expect(block).toContain('禁止用「夜深了」');
  });

  it('分数达标或 partial 不携带——闭环只针对真欠账', () => {
    const block = buildCarryoverBlock([
      { chapterNo: 3, status: 'stalled', score: 0.6, missingEvents: [], reasons: [] },
      { chapterNo: 4, status: 'partial', score: 0.3, missingEvents: ['某事件'], reasons: [] },
    ]);
    expect(block).toBe('');
  });

  it('没有欠账 → 空串（注入处跳过，不产空标题）', () => {
    expect(buildCarryoverBlock([])).toBe('');
    expect(
      buildCarryoverBlock([{ chapterNo: 1, status: 'fulfilled', score: 0.9, missingEvents: [], reasons: [] }]),
    ).toBe('');
  });

  it('最多携带 2 章，事件每条截断到 60 字', () => {
    const longEvent = '极长的章纲事件描述'.repeat(30);
    const block = buildCarryoverBlock([
      { chapterNo: 8, status: 'stalled', score: 0.1, missingEvents: [longEvent], reasons: ['信息增量没落地：甲、乙'] },
      { chapterNo: 9, status: 'stalled', score: 0.2, missingEvents: [longEvent], reasons: ['章末钩子没有兑现：丙、丁'] },
      { chapterNo: 10, status: 'stalled', score: 0.2, missingEvents: [longEvent], reasons: [] },
    ]);
    expect(block).toContain('第 8 章');
    expect(block).toContain('第 9 章');
    expect(block).not.toContain('第 10 章');
    expect(block).toContain('…');
    expect(block.length).toBeLessThan(1200);
  });
});
