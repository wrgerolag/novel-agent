/**
 * 审查项定位失效判定（S-08）的边界。
 *
 * 盯三件事：
 * 1. 正文被改短 → 越界判失效，不能「照旧高亮」；
 * 2. 句末标点/接续变化 → 仍算有效（误判会让作者失去历史提示）；
 * 3. 句子被换掉 → 判失效（这才是高亮错位的来源）。
 */
import { describe, expect, it } from 'vitest';

import { checkFindingSpan, STALE_PREFIX_MATCH } from './finding-span';

const BODY = '雨落在瓦上，他把信收进袖中。第二天他才知道，那封信从没到过该到的地方。';

describe('审查项定位失效', () => {
  it('span 与 quote 对得上 → 有效', () => {
    const spanStart = BODY.indexOf('他把信收进袖中');
    const spanEnd = spanStart + '他把信收进袖中'.length;
    const check = checkFindingSpan({ body: BODY, spanStart, spanEnd, quote: '他把信收进袖中' });
    expect(check).toMatchObject({ stale: false, reason: null, matchRatio: 1 });
  });

  it('句末标点变成省略号、后面接了半句 → 仍有效（不该因为修订误伤历史提示）', () => {
    const spanStart = BODY.indexOf('雨落在瓦上');
    const spanEnd = spanStart + '雨落在瓦上，他把信收进袖中。'.length;
    const check = checkFindingSpan({
      body: BODY,
      spanStart,
      spanEnd,
      quote: '雨落在瓦上，他把信收进袖中……',
    });
    expect(check.stale).toBe(false);
    expect(check.matchRatio).toBeGreaterThanOrEqual(STALE_PREFIX_MATCH);
  });

  it('句子被整段换掉 → 失效，原因写明 quote_mismatch', () => {
    const spanStart = BODY.indexOf('第二天');
    const spanEnd = BODY.length;
    const check = checkFindingSpan({
      body: BODY,
      spanStart,
      spanEnd,
      quote: '他终于明白那封信早已烧成灰',
    });
    expect(check).toMatchObject({ stale: true, reason: 'quote_mismatch' });
    expect(check.matchRatio).toBeLessThan(STALE_PREFIX_MATCH);
  });

  it('正文被改短导致 span 越界 → 失效（老数据没有 quote 也一样）', () => {
    const check = checkFindingSpan({
      body: '短了。',
      spanStart: 20,
      spanEnd: 30,
      quote: null,
    });
    expect(check).toMatchObject({ stale: true, reason: 'span_out_of_range' });
  });

  it('没有 quote 的老数据：span 在范围内就算有效，不整批灰掉', () => {
    const check = checkFindingSpan({ body: BODY, spanStart: 0, spanEnd: 4, quote: null });
    expect(check).toMatchObject({ stale: false, matchRatio: 1 });
  });

  it('空白差异不影响判定（正文含换行、quote 是单行）', () => {
    const body = '雨落在瓦上，\n他把信收进袖中。';
    const check = checkFindingSpan({
      body,
      spanStart: 0,
      spanEnd: body.indexOf('袖中') + 2,
      quote: '雨落在瓦上，他把信收进袖中',
    });
    expect(check.stale).toBe(false);
  });
});
