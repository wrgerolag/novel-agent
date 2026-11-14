/**
 * 审查项定位失效判定（S-08）。
 *
 * 问题：`style_findings` 存的是 `span_start/span_end + quote`，但正文会被修订、
 * 会被作者手改、甚至会被整段重写。改过之后旧的偏移照样指向某个位置——只不过指向的是
 * **别的句子**。界面上表现为「高亮错位」：点开一条「套话」提示，高亮的却是一段正常描写。
 *
 * 做法：读取时用 `body.slice(span)` 与 `quote` 做近似比对（去掉空白后前缀匹配 ≥80%）。
 * 对不上就标 stale，界面灰显、不再计入统计，也不允许「跳转到此处」。
 *
 * 为什么用前缀匹配而不是全等：修订常常只是在引用句后面接了半句，或把句末标点从
 * 「。」换成「……」，这些不该判失效；但换了主语、改了动词就必须判失效。
 */
'use strict';

/** 判定阈值：去空白后正文字段与 quote 的公共前缀占比 ≥ 此值即视为仍指向原处。 */
export const STALE_PREFIX_MATCH = 0.8;

function normalize(text: string): string {
  // 只去空白：全角/半角标点在中文正文里是有意义的，不能一起抹掉
  return text.replace(/\s+/gu, '');
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

export interface FindingSpanCheckInput {
  readonly body: string;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly quote?: string | null | undefined;
}

export interface FindingSpanCheck {
  readonly stale: boolean;
  /** 失效原因，写进 DTO 让界面能解释「为什么这条灰了」。 */
  readonly reason: 'span_out_of_range' | 'quote_mismatch' | 'no_quote' | null;
  /** 实际命中比例（0..1），便于排查阈值是否合适。 */
  readonly matchRatio: number;
}

/**
 * 这条审查项还指向原来的句子吗？
 *
 * - 没有 quote：只能信 span，落在正文范围内就算有效（老数据没有 quote，不该整批灰掉）；
 * - span 越界：直接失效（正文被截短/版本被替换）；
 * - 有 quote：算归一化后的前缀命中比例。
 */
export function checkFindingSpan(input: FindingSpanCheckInput): FindingSpanCheck {
  const body = input.body;
  const start = Math.max(0, Math.trunc(input.spanStart));
  const end = Math.max(start, Math.trunc(input.spanEnd));
  const quote = input.quote ?? null;
  if (start > body.length || end > body.length) {
    return { stale: true, reason: 'span_out_of_range', matchRatio: 0 };
  }
  if (quote === null || normalize(quote) === '') {
    return { stale: false, reason: null, matchRatio: 1 };
  }
  const target = normalize(quote);
  const actual = normalize(body.slice(start, end));
  // 正文里实际那一段可能是 quote 的前缀（span 比 quote 短），反向也要算
  const matched = Math.max(commonPrefixLength(actual, target), commonPrefixLength(target, actual));
  const ratio = target.length === 0 ? 1 : matched / target.length;
  if (ratio >= STALE_PREFIX_MATCH) {
    return { stale: false, reason: null, matchRatio: ratio };
  }
  // quote 在正文别处还能找到：说明只是偏移漂了，归根结底仍属于失效（不能靠 span 高亮）
  return { stale: true, reason: 'quote_mismatch', matchRatio: ratio };
}
