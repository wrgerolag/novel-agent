/**
 * L3 文风样本的「无档案」来源（作家视角 v2 · A 层）。
 *
 * 改造前 L3 样本只有一个来源：`archives.style.samples`，而档案要靠「档案抽取」这条
 * 分钟级到小时级、按字数计费的旁路任务产出。于是「不抽档案」= 仿写强度形同虚设，
 * 而作者的体感正是「必须先抽档案，模型才会参考那本书」。
 *
 * 这里把 L3 改成两条腿：
 * 1. 档案样本存在时**优先**用（它是模型挑过的，质量更高）；
 * 2. 不足的额度用参考书原文块补齐（`listRefStyleChunks` 均匀取样，零模型调用）。
 *
 * 三条口径：
 * - 取样是**按位置均匀**的，不是按本章剧情：L3 是声线锚点，同一批样本每章复用；
 * - 截断只切在句末，绝不从半个句子里起头（半个句子会教出半截话的节奏）；
 * - 多本书时**轮流取**，不让第一本书吃满全部额度——多声线是「重」档的本意。
 */
'use strict';

/** 单条样本上限（≈540 token @k=1.7，5 条正好落在 sample 段 3% 预算附近）。 */
export const STYLE_SAMPLE_MAX_CHARS = 320;
/** 太短的块撑不起声线，直接跳过。 */
export const STYLE_SAMPLE_MIN_CHARS = 120;

const SENTENCE_END = /[。！？…；!?;\n]/u;
/** 句末标点后可能跟的收尾引号/括号，跟着一起切。 */
const TRAILING_MARKS = /[」』”’）)】》]/u;
const CHAPTER_HEADING = /^第[0-9０-９一二三四五六七八九十百千零两]+[章节回][^\n]{0,40}\n/u;

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/**
 * 把一块原文截成一条样本：优先切在句末，退而求其次切在上限处。
 * 返回 null = 这块不够长 / 只剩标点，不该当样本。
 */
export function shapeStyleSample(text: string, maxChars = STYLE_SAMPLE_MAX_CHARS): string | null {
  let body = normalizeWhitespace(text);
  // 块首有时正好是上一块的章标题行（切块不跨章，但章节正文首行可能带标题）
  body = body.replace(CHAPTER_HEADING, '').trim();
  if (body.length < STYLE_SAMPLE_MIN_CHARS) return null;
  if (body.length > maxChars) {
    // 从 60% 处开始找句末：太靠前会把样本切得过短，失去段落呼吸感
    const floor = Math.floor(maxChars * 0.6);
    let cut = -1;
    for (let index = floor; index < maxChars; index += 1) {
      if (SENTENCE_END.test(body[index] ?? '')) {
        cut = index + 1;
        while (cut < maxChars && TRAILING_MARKS.test(body[cut] ?? '')) cut += 1;
      }
    }
    body = body.slice(0, cut > 0 ? cut : maxChars).trim();
  }
  if (body.length < STYLE_SAMPLE_MIN_CHARS) return null;
  return body;
}

export interface StyleSampleCandidate {
  readonly refId: string;
  readonly chunkId: string;
  readonly body: string;
}

/**
 * 从候选块里挑出 `limit` 条样本（多本书轮流取，按 `chunkId` 与「同前缀」双重去重）。
 *
 * 返回的顺序即注入顺序，调用方不要再排序：换书顺序会改前缀哈希。
 */
export function buildStyleSamples(
  candidates: readonly StyleSampleCandidate[],
  input: { readonly limit: number; readonly maxChars?: number },
): string[] {
  if (input.limit <= 0) return [];
  const maxChars = input.maxChars ?? STYLE_SAMPLE_MAX_CHARS;
  const byRef = new Map<string, StyleSampleCandidate[]>();
  for (const candidate of candidates) {
    const list = byRef.get(candidate.refId);
    if (list === undefined) byRef.set(candidate.refId, [candidate]);
    else list.push(candidate);
  }
  const queues = [...byRef.values()];
  const picked: string[] = [];
  // 轮转：第 1 轮每本取第 1 块，第 2 轮每本取第 2 块……
  for (let round = 0; picked.length < input.limit; round += 1) {
    let advanced = false;
    for (const queue of queues) {
      if (picked.length >= input.limit) break;
      const candidate = queue[round];
      if (candidate === undefined) continue;
      advanced = true;
      const sample = shapeStyleSample(candidate.body, maxChars);
      if (sample === null) continue;
      // 相邻块有 80 字重叠：后一块的开头正是前一块的结尾。用「前 48 字是否已出现在
      // 已选样本里」判重，比整串比较便宜，又能抓住这种**不是全等**的重复。
      const key = sample.slice(0, 48);
      if (picked.some((existing) => existing.includes(key))) continue;
      picked.push(sample);
    }
    if (!advanced) break;
  }
  return picked;
}
