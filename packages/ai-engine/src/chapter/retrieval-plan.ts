/**
 * 生成前的「检索规划」（作家视角 v2 · A+B 的 B 层）。
 *
 * 问题：改造前每一章的参考书查询串只有一条——章纲正文 + 近章摘要，由 `buildReferenceQuery`
 * 拼出来。模型写「渡口的审讯」与写「雪夜的告别」拿到的是同一套检索词，参考书只能瞎撞。
 *
 * 本模块只做一件事：让模型在动笔前先看一眼**参考书的目录**与本章章纲，说出
 * 「这一章我要翻哪几处」（2–4 条检索意图）。执行检索仍然走既有的
 * `recallReferencePassages`（三路混合 + RRF + 重排），本模块不碰检索、不碰流式。
 *
 * 三条硬边界：
 * 1. **失败只降级**：超时 / 非 JSON / schema 不符 → `skipped`，调用方退回确定性词项（章纲词项），
 *    绝不因为「规划没做出来」而让章节生成失败；
 * 2. **不写正文**：system 明确禁止输出剧情、禁止代写；输出只有检索意图；
 * 3. **有上限**：最多 `RETRIEVAL_PLAN_MAX_QUERIES` 条，每条 query 截到 200 字——
 *    规划本身是一次便宜的旁路调用，不能变成第二次长文生成。
 */
'use strict';

import type { ChatGateway } from '../gateway/types';
import { resolveTaskPrompt } from '../prompts/task-prompt';
import { tryParseJsonPayload } from '../util/json-payload';

/** 一次规划最多几条检索意图（再多就是拿规划当全库扫描）。 */
export const RETRIEVAL_PLAN_MAX_QUERIES = 4;
/** 单条检索串上限（与 `REFERENCE_QUERY_MAX_CHARS` 同量级，避免词项被稀释）。 */
export const RETRIEVAL_PLAN_QUERY_MAX_CHARS = 200;
/** 规划调用的默认超时：超时即降级，不把生成卡在旁路调用上。 */
export const RETRIEVAL_PLAN_TIMEOUT_MS = 20_000;
/** 目录里每本书最多列几章标题（只作「这本书写了什么场面」的索引）。 */
export const RETRIEVAL_CATALOG_MAX_CHAPTERS = 40;

export interface RetrievalCatalogBook {
  readonly refId: string;
  readonly title: string;
  /** 参与正文的章标题（`role='content'`，已按 idx 升序）；可为空。 */
  readonly chapterTitles: readonly string[];
}

export interface RetrievalIntent {
  /** 模型点名的书名（未匹配到目录时保留原样，由调用方决定检索范围）。 */
  readonly book: string | null;
  /** 送给向量路/词法路的查询串（关键词拼成的短语，不是整句）。 */
  readonly query: string;
  /** 只喂词法/实体两路的词项（关键词原文）。 */
  readonly terms: readonly string[];
  /** 模型给的理由（≤60 字，只用于留痕与界面展示）。 */
  readonly reason: string;
}

export interface RetrievalPlanResult {
  readonly status: 'completed' | 'skipped';
  readonly intents: readonly RetrievalIntent[];
  readonly usage: { readonly tokensIn: number; readonly tokensOut: number };
  readonly durationMs: number;
  readonly errorCode?: 'E_PLAN_SKIPPED' | 'E_PLAN_INVALID' | 'E_PLAN_EMPTY';
  readonly detail?: string;
}

/** 检索规划 system 提示词的内置兜底（与迁移 0070 的播种内容逐字一致）。 */
export const RETRIEVAL_PLAN_SYSTEM_PROMPT = [
  '你是长篇小说的资料检索规划员。作者正要动笔写下一章，你只决定「该去参考书里翻哪几处作参照」，不写正文、不改剧情。',
  '给你参考书的目录（书名 + 章节标题）与本章章纲。',
  '只输出一个 JSON 对象：{"queries":[{"book":"书名","keywords":["词1","词2"],"reason":"不超过 20 字的理由"}]}',
  '硬性要求：',
  '① 最多 4 条；宁少不滥，确实需要参照时才给。',
  '② book 必须逐字取自目录里的书名；拿不准就填空字符串 ""，表示在所有参与的书里找。',
  '③ keywords 是能直接命中原文的实词：人名、地名、器物、动作、场面类型（如「雪夜」「审讯」「渡口」），2–4 个；',
  '   不要整句，不要抽象评价（如「文笔细腻」「氛围感强」）。',
  '④ 只规划写法上的参照：同类场面怎么调度、情绪怎么铺、节奏怎么切；',
  '   不要规划剧情走向，也不要把参考书的情节写成本章将要发生的事。',
  '⑤ 不要输出解释或 Markdown；没有可规划的就输出 {"queries":[]}。',
].join('\n');

function clampText(value: string, max: number): string {
  const text = value.replace(/\s+/gu, ' ').trim();
  return text.length <= max ? text : text.slice(0, max);
}

/** 目录文本：书名 + 章标题。标题多于上限时均匀抽，不把开头几章当全书。 */
export function buildRetrievalCatalogText(books: readonly RetrievalCatalogBook[]): string {
  const lines: string[] = [];
  for (const book of books) {
    lines.push(`《${book.title}》`);
    const titles = book.chapterTitles.filter((title) => title.trim() !== '');
    const limit = RETRIEVAL_CATALOG_MAX_CHAPTERS;
    const picked =
      titles.length <= limit
        ? titles
        : // 首尾都要包含：抽掉的最后一章往往正是全书收束的写法参照
          Array.from({ length: limit }, (_unused, index) =>
            titles[Math.round((index * (titles.length - 1)) / (limit - 1))]!,
          );
    for (const title of picked) lines.push(`- ${clampText(title, 40)}`);
    if (titles.length > limit) lines.push(`- （另有 ${String(titles.length - limit)} 章未列出）`);
  }
  return lines.join('\n');
}

export function buildRetrievalUserPrompt(input: {
  readonly catalog: string;
  readonly outline: string;
}): string {
  return [
    `参考书目录：\n${input.catalog === '' ? '（没有可用目录）' : input.catalog}`,
    `本章章纲：\n${clampText(input.outline, 1200)}`,
  ].join('\n\n');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 关键词数组容错：允许字符串数组、逗号分隔字符串、或 `{text}` 对象数组。 */
function asKeywords(value: unknown): string[] {
  if (typeof value === 'string') {
    return value
      .split(/[,，、;；\s]+/u)
      .map((item) => item.trim())
      .filter((item) => item !== '');
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (text !== '') out.push(text);
      continue;
    }
    const record = asRecord(entry);
    if (record !== null) {
      const text = asString(record.text ?? record.keyword ?? record.word);
      if (text !== '') out.push(text);
    }
  }
  return out;
}

/**
 * 从模型输出解析检索意图（容忍围栏、前后解释、`queries`/`intents`/裸数组三种形状）。
 *
 * 只做「能读懂就尽力读懂」：任何单条坏数据都只丢掉那一条，不让整份规划作废——
 * 规划本来就是可选增强，多丢一条的代价远小于整段降级。
 */
export function parseRetrievalPlanText(text: string): RetrievalIntent[] {
  // P1-3：统一抽取。对象优先（`{queries:[...]}`），退化形态才是裸数组——
  // 与旧实现同序，只是把「取首尾括号切片」换成括号配对，JSON 后跟解释不再切坏。
  const raw = ((): unknown => {
    const object = tryParseJsonPayload(text, { expect: 'object' });
    if (object !== null) return object;
    const array = tryParseJsonPayload(text, { expect: 'array' });
    if (array !== null) return array;
    throw new Error('输出中没有 JSON 对象');
  })();

  const record = asRecord(raw);
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(record?.queries)
      ? (record?.queries as unknown[])
      : Array.isArray(record?.intents)
        ? (record?.intents as unknown[])
        : null;
  if (list === null) throw new Error('JSON 里没有 queries 数组');

  const out: RetrievalIntent[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    // 允许条目直接是字符串（模型偶尔只给一串关键词）。
    const item = typeof entry === 'string' ? { keywords: entry } : asRecord(entry);
    if (item === null) continue;
    const keywords = asKeywords(item.keywords ?? item.terms ?? item.keyword);
    const explicitQuery = asString(item.query);
    const query = clampText(
      explicitQuery !== '' ? explicitQuery : keywords.join(' '),
      RETRIEVAL_PLAN_QUERY_MAX_CHARS,
    );
    if (query === '') continue;
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const book = asString(item.book ?? item.title ?? item.ref);
    out.push({
      book: book === '' ? null : clampText(book, 80),
      query,
      terms: keywords.slice(0, 6).map((keyword) => clampText(keyword, 30)),
      reason: clampText(asString(item.reason ?? item.intent ?? item.why), 60),
    });
    if (out.length >= RETRIEVAL_PLAN_MAX_QUERIES) break;
  }
  return out;
}

/**
 * 把模型点名的书对到目录里的 refId。
 *
 * 只认三种可靠匹配：书名全等 → 去书名号全等 → 互相包含（模型常写简称如「雪中」对《雪中悍刀行》）。
 * 匹配不上的返回 null，由调用方把检索范围退回「全部参与的书」，**绝不猜**。
 */
export function matchCatalogBook(
  books: readonly RetrievalCatalogBook[],
  book: string | null,
): RetrievalCatalogBook | null {
  if (book === null) return null;
  const normalize = (value: string): string =>
    value
      .replace(/[《》〈〉「」【】\s]/gu, '')
      .replace(/[（(].*?[)）]/gu, '')
      .toLowerCase();
  const needle = normalize(book);
  if (needle === '') return null;
  const exact = books.find((item) => normalize(item.title) === needle);
  if (exact !== undefined) return exact;
  const contained = books.filter((item) => {
    const title = normalize(item.title);
    return title !== '' && (title.includes(needle) || needle.includes(title));
  });
  // 命中多本 = 模型给的简称有歧义，宁可不限定范围
  return contained.length === 1 ? contained[0]! : null;
}

export interface PlanRetrievalInput {
  readonly gateway: ChatGateway;
  readonly outline: string;
  readonly books: readonly RetrievalCatalogBook[];
  readonly timeoutMs?: number;
  /** 规划用采样温度（默认 0.2：要稳定，不要发散）。 */
  readonly temperature?: number;
}

/**
 * 调一次模型做检索规划。
 * 目录为空（书目连章标题都没有）直接 `skipped`：没有索引可读时，规划出来的词只会是空想。
 */
export async function planReferenceRetrieval(
  input: PlanRetrievalInput,
): Promise<RetrievalPlanResult> {
  const startedAt = Date.now();
  const catalog = buildRetrievalCatalogText(input.books);
  if (catalog.trim() === '' || input.outline.trim() === '') {
    return {
      status: 'skipped',
      intents: [],
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: 0,
      errorCode: 'E_PLAN_EMPTY',
      detail: '没有可用的参考书目录或章纲为空',
    };
  }
  const timeoutMs = input.timeoutMs ?? RETRIEVAL_PLAN_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    // P1-5：检索规划提示词进版本库；库缺失回落常量。
    const planSystem = (
      await resolveTaskPrompt('T.retrieval_plan', RETRIEVAL_PLAN_SYSTEM_PROMPT)
    ).content;
    const call = input.gateway.streamChat({
      messages: [
        { role: 'system', content: planSystem },
        {
          role: 'user',
          content: buildRetrievalUserPrompt({ catalog, outline: input.outline }),
        },
      ],
      temperature: input.temperature ?? 0.2,
      // 规划只需要一小段 JSON：不设上限时模型会顺手写一篇「检索思路」
      maxTokens: 500,
    });
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`检索规划超时（${String(timeoutMs)}ms）`));
      }, timeoutMs);
      // 不 block 进程退出：规划只是旁路
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    const result = await Promise.race([call, timeout]);
    const intents = parseRetrievalPlanText(result.text);
    return {
      status: 'completed',
      intents,
      usage: { tokensIn: result.usage.tokensIn, tokensOut: result.usage.tokensOut },
      durationMs: result.durationMs ?? Date.now() - startedAt,
      ...(intents.length === 0 ? { errorCode: 'E_PLAN_EMPTY' as const, detail: '模型认为本章不需要额外参照' } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const invalid = /JSON|schema|queries/u.test(message);
    return {
      status: 'skipped',
      intents: [],
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: Date.now() - startedAt,
      errorCode: invalid ? 'E_PLAN_INVALID' : 'E_PLAN_SKIPPED',
      detail: message,
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
