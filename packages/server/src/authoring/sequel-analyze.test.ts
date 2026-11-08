/**
 * 续写分析的纯规则（A 项）：账本窗口选段与失败原因提取。
 *
 * 这两条都决定「界面上的数字对不对」：
 * - 窗口只吃游标之后、且不越过第一个没抽出梗概的章（越过就永远补不回来）；
 * - 失败原因不能只剩一个数字，错误码/消息要能原样摆给作者。
 */
import { describe, expect, it } from 'vitest';

import { failureCodeOf, selectLedgerWindow } from './sequel-analyze';

const rows = (from: number, to: number): readonly { chapterNo: number }[] =>
  Array.from({ length: to - from + 1 }, (_, index) => ({ chapterNo: from + index }));

describe('账本窗口选段', () => {
  it('只吃游标之后的章：第三轮不会把第 1 章再烧一遍', () => {
    const picked = selectLedgerWindow(rows(1, 250), { cursor: 200 });
    expect(picked[0]?.chapterNo).toBe(201);
    expect(picked[picked.length - 1]?.chapterNo).toBe(250);
  });

  it('有章没抽出梗概就停在它之前：游标不越过这个洞', () => {
    const picked = selectLedgerWindow(rows(1, 10), { cursor: 0, firstFailureNo: 5 });
    expect(picked.map((row) => row.chapterNo)).toEqual([1, 2, 3, 4]);
  });

  it('失败发生在游标之前不算数（那是上一轮已经处理过的章）', () => {
    const picked = selectLedgerWindow(rows(1, 10), { cursor: 6, firstFailureNo: 3 });
    expect(picked.map((row) => row.chapterNo)).toEqual([7, 8, 9, 10]);
  });

  it('没有失败也没有剩余就是空窗口（不调用模型）', () => {
    expect(selectLedgerWindow(rows(1, 10), { cursor: 10 })).toEqual([]);
  });
});

describe('失败原因', () => {
  it('优先给错误码，其次给消息前 120 字', () => {
    const withCode = Object.assign(new Error('上游超时'), { code: 'E_MODEL_TIMEOUT' });
    expect(failureCodeOf(withCode)).toBe('E_MODEL_TIMEOUT');
    expect(failureCodeOf(new Error('模型返回空梗概'))).toBe('模型返回空梗概');
    expect(failureCodeOf('boom')).toBe('boom');
    expect(failureCodeOf(new Error('x'.repeat(500)))).toHaveLength(120);
  });
});
