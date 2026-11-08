/**
 * 续写分析：把"已完成正文"变成续写能用的三样东西。
 *
 * - `梗概`：逐章一段话（由档案抽取的收据带出来，本模块只负责按批喂模型）；
 * - `账本 recap`：不可推翻的既成事实 + 每个人物此刻的状态；
 * - `线索 threads`：原作者埋了没还的坑——续写最容易翻车就翻在这条上。
 *
 * 三条纪律：
 * 1. **分批 + 增量**：一本 200 章的书不可能一次塞进上下文。`mergeRecap` 让每一批
 *    都在上一批的账本上续写，否则每批各自理解全书，最后账本自相矛盾；
 * 2. **一切失败只让这一段降级，不让整本失败**：某批模型给了坏 JSON 就记下收据继续下一批，
 *    拿到的线索少几条远比"分析整体报错、作者不敢续写"要好；
 * 3. **模型不能自己造章号**：`setChapterNo`/`facts` 里的章号一律夹到实际扫过的区间内，
 *    越界的直接丢掉——错的章号会比缺的章号更久地误导后续生成。
 */
'use strict';

import type { ChatSampling } from '@novel/shared-types';

import type { ChatGateway } from '../gateway/types';

export const SEQUEL_THREADS_BATCH_CHAPTERS = 12;
export const SEQUEL_RECAP_BATCH_CHAPTERS = 20;
export const SEQUEL_SUMMARY_MAX_CHARS = 240;
export const SEQUEL_THREAD_LABEL_MAX_CHARS = 60;
export const SEQUEL_FACT_MAX_ITEMS = 200;
export const SEQUEL_THREAD_MAX_ITEMS = 60;

export interface ChapterSummary {
  readonly chapterNo: number;
  readonly summary: string;
}

export interface SequelThreadDraft {
  readonly label: string;
  readonly setChapterNo: number | null;
  readonly note: string | null;
}

export interface SequelCharacterState {
  readonly name: string;
  readonly role: string | null;
  readonly state: string;
  readonly lastChapterNo: number | null;
}

export interface SequelRecap {
  readonly summary: string;
  readonly facts: readonly { readonly chapterNo: number | null; readonly event: string }[];
  readonly characters: readonly SequelCharacterState[];
  readonly openQuestions: readonly string[];
  /** 已经扫到第几章（断点续跑与"账本是否覆盖全书"的唯一判据）。 */
  readonly throughChapterNo: number;
}

export interface SequelStepReceipt {
  readonly step: 'threads' | 'recap';
  readonly chapterFrom: number;
  readonly chapterTo: number;
  readonly status: 'done' | 'failed';
  readonly items: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly durationMs: number;
  readonly errorCode: string | null;
}

export const EMPTY_RECAP: SequelRecap = {
  summary: '',
  facts: [],
  characters: [],
  openQuestions: [],
  throughChapterNo: 0,
};

function normalizeKey(value: string): string {
  return value.replace(/\s+/gu, '').toLocaleLowerCase('zh-CN');
}

/** 「第12章：某某死了」→ 章号与正文；模型给的章号形式五花八门，这里只认前缀那一种。 */
const FACT_CHAPTER_PREFIX = /^第\s*(\d+)\s*章\s*[:：]?\s*/u;

export function splitFactChapterNo(event: string): { chapterNo: number | null; text: string } {
  const match = FACT_CHAPTER_PREFIX.exec(event.trim());
  if (match === null) return { chapterNo: null, text: event.trim() };
  return { chapterNo: Number.parseInt(match[1] ?? '', 10), text: event.trim().slice(match[0].length) };
}

/** 把梗概压成给模型看的清单；每条截到固定长度，防止一批就把窗口吃满。 */
export function formatSummaryBlock(items: readonly ChapterSummary[]): string {
  return items
    .map((item) => {
      const text = item.summary.trim().replace(/\s+/gu, ' ');
      const clipped = text.length <= SEQUEL_SUMMARY_MAX_CHARS ? text : `${text.slice(0, SEQUEL_SUMMARY_MAX_CHARS)}…`;
      return `第${String(item.chapterNo)}章：${clipped}`;
    })
    .join('\n');
}

export function chunkChapters(
  items: readonly ChapterSummary[],
  size: number,
): readonly (readonly ChapterSummary[])[] {
  const bounded = Math.max(1, Math.trunc(size));
  const out: (readonly ChapterSummary[])[] = [];
  for (let start = 0; start < items.length; start += bounded) {
    out.push(items.slice(start, start + bounded));
  }
  return out;
}

/** 与大纲候选同一手法：容忍 Markdown 围栏与前后废话，但核心必须是 JSON 对象。 */
function extractJsonObject(text: string, finishReason?: string | null): Record<string, unknown> {
  let candidate = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(candidate);
  if (fenced?.[1] !== undefined) candidate = fenced[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) {
    // 被 max_tokens 砍断的输出长得就是这样：有头没尾。
    // 不能笼统报「不是 JSON 对象」——那会让人去改提示词，而真正该改的是输出预算。
    if (finishReason === 'length') throw new Error('输出被 max_tokens 截断（finish_reason=length），JSON 不完整');
    throw new Error('模型输出不是 JSON 对象');
  }
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('模型输出不是 JSON 对象');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (finishReason === 'length') {
      throw new Error('输出被 max_tokens 截断（finish_reason=length），JSON 不完整');
    }
    throw error;
  }
}

function positiveIntOrNull(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * 线索输出 → 草稿。章号必须夹在 `[from, to]` 之内：
 * 模型很爱把"我记得书里有过"的章号写成它想要的顺序，错的章号会一路带到线索板和注入里。
 */
export function parseSequelThreadsOutput(
  text: string,
  range: { readonly from: number; readonly to: number },
  meta: { readonly finishReason?: string | null | undefined } = {},
): readonly SequelThreadDraft[] {
  const row = extractJsonObject(text, meta.finishReason);
  const list = Array.isArray(row['threads']) ? row['threads'] : [];
  const out: SequelThreadDraft[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    const label = typeof raw['label'] === 'string' ? raw['label'].trim() : '';
    if (label === '') continue;
    const key = normalizeKey(label);
    if (seen.has(key)) continue;
    seen.add(key);
    const chapter = positiveIntOrNull(raw['setChapterNo']);
    out.push({
      label: label.length <= SEQUEL_THREAD_LABEL_MAX_CHARS ? label : `${label.slice(0, SEQUEL_THREAD_LABEL_MAX_CHARS)}…`,
      setChapterNo: chapter !== null && chapter >= range.from && chapter <= range.to ? chapter : null,
      note: typeof raw['note'] === 'string' && raw['note'].trim() !== '' ? raw['note'].trim() : null,
    });
  }
  return out.slice(0, SEQUEL_THREAD_MAX_ITEMS);
}

/** 账本输出 → recap。所有列表都按归一化文本去重，重复的事实不是"更确定"，只是噪音。 */
export function parseSequelRecapOutput(
  text: string,
  range: { readonly from: number; readonly to: number },
  meta: { readonly finishReason?: string | null | undefined } = {},
): SequelRecap {
  const row = extractJsonObject(text, meta.finishReason);
  const facts: { chapterNo: number | null; event: string }[] = [];
  const factKeys = new Set<string>();
  for (const item of Array.isArray(row['facts']) ? row['facts'] : []) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    const split = splitFactChapterNo(item);
    const key = normalizeKey(split.text);
    if (factKeys.has(key)) continue;
    factKeys.add(key);
    // 章号原样保留：账本里的事实经常引用**更早**的章（"第3章埋的灯在第40章才解释"），
    // 夹在本批区间内反而是错的——与线索不同，线索必须是本批埋下的。
    facts.push({ chapterNo: split.chapterNo, event: split.text });
  }
  const characters: SequelCharacterState[] = [];
  const names = new Set<string>();
  for (const item of Array.isArray(row['characters']) ? row['characters'] : []) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
    const state = typeof raw['state'] === 'string' ? raw['state'].trim() : '';
    if (name === '' || state === '') continue;
    const key = normalizeKey(name);
    if (names.has(key)) continue;
    names.add(key);
    characters.push({
      name,
      role: typeof raw['role'] === 'string' && raw['role'].trim() !== '' ? raw['role'].trim() : null,
      state,
      lastChapterNo: positiveIntOrNull(raw['lastChapterNo']),
    });
  }
  const openQuestions: string[] = [];
  const questions = new Set<string>();
  for (const item of Array.isArray(row['openQuestions']) ? row['openQuestions'] : []) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    const key = normalizeKey(item);
    if (questions.has(key)) continue;
    questions.add(key);
    openQuestions.push(item.trim());
  }
  return {
    summary: typeof row['summary'] === 'string' ? row['summary'].trim() : '',
    facts: facts.slice(0, SEQUEL_FACT_MAX_ITEMS),
    characters,
    openQuestions,
    throughChapterNo: range.to,
  };
}

/**
 * 两批账本合并：后一批覆盖前一批同名人物的状态（"此刻怎样"只保留最后一次），
 * 事实与未决问题取并集，`summary` 取后一批（模型看到的书更完整）。
 */
export function mergeRecap(previous: SequelRecap | null, next: SequelRecap): SequelRecap {
  if (previous === null) return next;
  const facts = [...previous.facts];
  const factKeys = new Set(facts.map((item) => normalizeKey(item.event)));
  for (const item of next.facts) {
    const key = normalizeKey(item.event);
    if (factKeys.has(key)) continue;
    factKeys.add(key);
    facts.push(item);
  }
  const byName = new Map<string, SequelCharacterState>();
  for (const item of [...previous.characters, ...next.characters]) {
    byName.set(normalizeKey(item.name), item);
  }
  const questions = [...previous.openQuestions];
  const questionKeys = new Set(questions.map((item) => normalizeKey(item)));
  for (const item of next.openQuestions) {
    const key = normalizeKey(item);
    if (questionKeys.has(key)) continue;
    questionKeys.add(key);
    questions.push(item);
  }
  return {
    summary: next.summary === '' ? previous.summary : next.summary,
    facts: facts.slice(0, SEQUEL_FACT_MAX_ITEMS),
    characters: [...byName.values()],
    openQuestions: questions,
    throughChapterNo: Math.max(previous.throughChapterNo, next.throughChapterNo),
  };
}

/** 已有账本 → 模型可读文本（增量续跑的输入）。 */
export function renderRecap(recap: SequelRecap | null): string {
  if (recap === null || (recap.summary === '' && recap.facts.length === 0 && recap.characters.length === 0)) {
    return '（尚无账本，从本段开始建立）';
  }
  const facts = recap.facts
    .slice(-40)
    .map((item) => `- ${item.chapterNo === null ? '' : `第${String(item.chapterNo)}章：`}${item.event}`)
    .join('\n');
  const characters = recap.characters
    .map((item) => `- ${item.name}${item.role === null ? '' : `（${item.role}）`}：${item.state}`)
    .join('\n');
  return [
    recap.summary === '' ? null : `概述：${recap.summary}`,
    facts === '' ? null : `既成事实：\n${facts}`,
    characters === '' ? null : `人物此刻：\n${characters}`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}

/** 跨批线索去重（同一句坑被两批各扫到一次很常见，尤其章界重叠处）。 */
export function dedupeThreads(batches: readonly (readonly SequelThreadDraft[])[]): readonly SequelThreadDraft[] {
  const out: SequelThreadDraft[] = [];
  const seen = new Set<string>();
  for (const batch of batches) {
    for (const item of batch) {
      const key = normalizeKey(item.label);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out.slice(0, SEQUEL_THREAD_MAX_ITEMS);
}

function codeOf(error: unknown): string {
  if (error instanceof Error) return error.name === 'ApiError' ? error.message.slice(0, 60) : 'E_MODEL_CALL';
  return 'E_MODEL_CALL';
}

/**
 * 库里的账本快照 → SequelRecap。
 *
 * JSONB 什么都可能装（手改过库、旧版本形状不同），所以这里逐字段校形状而不是 `as` 一把梭：
 * 拿着半截数据续跑，产出的是一份看起来正常、实际丢了一半事实的账本。
 */
export function recapFromJson(value: unknown): SequelRecap | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const facts: { chapterNo: number | null; event: string }[] = [];
  for (const item of Array.isArray(row['facts']) ? row['facts'] : []) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    const event = typeof raw['event'] === 'string' ? raw['event'].trim() : '';
    if (event === '') continue;
    facts.push({
      event,
      chapterNo: Number.isInteger(Number(raw['chapterNo'])) && Number(raw['chapterNo']) > 0
        ? Number(raw['chapterNo'])
        : null,
    });
  }
  const characters: SequelCharacterState[] = [];
  for (const item of Array.isArray(row['characters']) ? row['characters'] : []) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
    const state = typeof raw['state'] === 'string' ? raw['state'].trim() : '';
    if (name === '' || state === '') continue;
    characters.push({
      name,
      role: typeof raw['role'] === 'string' && raw['role'].trim() !== '' ? raw['role'].trim() : null,
      state,
      lastChapterNo: Number.isInteger(Number(raw['lastChapterNo'])) && Number(raw['lastChapterNo']) > 0
        ? Number(raw['lastChapterNo'])
        : null,
    });
  }
  return {
    summary: typeof row['summary'] === 'string' ? row['summary'] : '',
    facts: facts.slice(0, SEQUEL_FACT_MAX_ITEMS),
    characters,
    openQuestions: (Array.isArray(row['openQuestions']) ? row['openQuestions'] : [])
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .map((item) => item.trim()),
    throughChapterNo:
      Number.isInteger(Number(row['throughChapterNo'])) && Number(row['throughChapterNo']) > 0
        ? Number(row['throughChapterNo'])
        : 0,
  };
}

export interface SequelModelStep {
  readonly gateway: ChatGateway;
  readonly sampling?: ChatSampling;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly isAborted?: () => Promise<boolean>;
}

/**
 * 逐批调用（线索或账本共用一套循环）。
 *
 * 单批失败不中断：记一条 failed 收据继续下一批，最后由调用方决定"要不要告诉作者少了哪几段"。
 * 取消（`isAborted`）与抽取同一口径立即返回，不硬撑到下一批。
 */
async function runBatches<T>(
  options: SequelModelStep & {
    readonly step: 'threads' | 'recap';
    readonly batches: readonly (readonly ChapterSummary[])[];
    readonly systemContent: (batch: readonly ChapterSummary[], index: number) => string;
    readonly userContent: string;
    readonly parse: (
      text: string,
      range: { from: number; to: number },
      finishReason?: string | null | undefined,
    ) => T;
    readonly onBatch?: ((value: T, receipt: SequelStepReceipt) => Promise<void>) | undefined;
  },
): Promise<{ readonly values: T[]; readonly receipts: SequelStepReceipt[]; readonly aborted: boolean }> {
  const values: T[] = [];
  const receipts: SequelStepReceipt[] = [];
  for (const [index, batch] of options.batches.entries()) {
    if ((await options.isAborted?.()) === true) return { values, receipts, aborted: true };
    const from = batch[0]?.chapterNo ?? 0;
    const to = batch[batch.length - 1]?.chapterNo ?? from;
    const startedAt = Date.now();
    let tokensIn = 0;
    let tokensOut = 0;
    let value: T | null = null;
    let errorCode: string | null = null;
    try {
      const result = await options.gateway.streamChat({
        messages: [
          { role: 'system', content: options.systemContent(batch, index) },
          { role: 'user', content: options.userContent },
        ],
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        ...(options.sampling === undefined ? {} : { sampling: options.sampling }),
      });
      tokensIn = result.usage.tokensIn;
      tokensOut = result.usage.tokensOut;
      value = options.parse(result.text, { from, to }, result.finishReason);
    } catch (error) {
      errorCode = codeOf(error);
    }
    const receipt: SequelStepReceipt = {
      step: options.step,
      chapterFrom: from,
      chapterTo: to,
      status: value === null ? 'failed' : 'done',
      items: value === null ? 0 : Array.isArray(value) ? value.length : 1,
      tokensIn,
      tokensOut,
      durationMs: Date.now() - startedAt,
      errorCode,
    };
    receipts.push(receipt);
    if (value !== null) {
      values.push(value);
      await options.onBatch?.(value, receipt);
    }
  }
  return { values, receipts, aborted: false };
}

export interface SequelThreadPassInput extends SequelModelStep {
  readonly workTitle: string;
  readonly existingChapterCount: number;
  readonly template: string;
  readonly summaries: readonly ChapterSummary[];
  readonly batchSize?: number;
  readonly onBatch?: (threads: readonly SequelThreadDraft[], receipt: SequelStepReceipt) => Promise<void>;
}

export async function analyzeSequelThreads(
  options: SequelThreadPassInput,
): Promise<{ threads: readonly SequelThreadDraft[]; receipts: SequelStepReceipt[]; aborted: boolean }> {
  const batches = chunkChapters(options.summaries, options.batchSize ?? SEQUEL_THREADS_BATCH_CHAPTERS);
  const run = await runBatches<readonly SequelThreadDraft[]>({
    gateway: options.gateway,
    ...(options.sampling === undefined ? {} : { sampling: options.sampling }),
    maxTokens: options.maxTokens,
    temperature: options.temperature,
    ...(options.isAborted === undefined ? {} : { isAborted: options.isAborted }),
    step: 'threads',
    batches,
    systemContent: (batch, index) =>
      render(options.template, {
        workTitle: options.workTitle,
        existingChapterCount: options.existingChapterCount,
        rangeFrom: batch[0]?.chapterNo ?? 0,
        rangeTo: batch[batch.length - 1]?.chapterNo ?? 0,
        batchNo: index + 1,
        batchCount: batches.length,
        summaries: formatSummaryBlock(batch),
      }),
    userContent: '只输出 JSON。没有未回收线索就输出 {"threads":[]}。',
    parse: (text, range, finishReason) => parseSequelThreadsOutput(text, range, { finishReason }),
    ...(options.onBatch === undefined
      ? {}
      : {
          onBatch: async (threads: readonly SequelThreadDraft[], receipt: SequelStepReceipt): Promise<void> => {
            await options.onBatch?.(threads, receipt);
          },
        }),
  });
  return { threads: dedupeThreads(run.values), receipts: run.receipts, aborted: run.aborted };
}

export interface SequelRecapPassInput extends SequelModelStep {
  readonly workTitle: string;
  readonly existingChapterCount: number;
  readonly template: string;
  readonly summaries: readonly ChapterSummary[];
  readonly previous: SequelRecap | null;
  readonly batchSize?: number;
  /** 每批完成就回调：账本要能边跑边看，也要能在中途失败时保住已经拿到的部分。 */
  readonly onBatch?: (recap: SequelRecap, receipt: SequelStepReceipt) => Promise<void>;
}

export async function buildSequelRecap(
  options: SequelRecapPassInput,
): Promise<{ recap: SequelRecap; receipts: SequelStepReceipt[]; aborted: boolean }> {
  const batches = chunkChapters(options.summaries, options.batchSize ?? SEQUEL_RECAP_BATCH_CHAPTERS);
  let acc = options.previous;
  const receipts: SequelStepReceipt[] = [];
  for (const [index, batch] of batches.entries()) {
    if ((await options.isAborted?.()) === true) {
      return { recap: acc ?? EMPTY_RECAP, receipts, aborted: true };
    }
    const from = batch[0]?.chapterNo ?? 0;
    const to = batch[batch.length - 1]?.chapterNo ?? from;
    const startedAt = Date.now();
    let tokensIn = 0;
    let tokensOut = 0;
    let parsed: SequelRecap | null = null;
    let errorCode: string | null = null;
    try {
      const result = await options.gateway.streamChat({
        messages: [
          {
            role: 'system',
            content: render(options.template, {
              workTitle: options.workTitle,
              existingChapterCount: options.existingChapterCount,
              rangeFrom: from,
              rangeTo: to,
              batchNo: index + 1,
              batchCount: batches.length,
              summaries: formatSummaryBlock(batch),
              previousRecap: renderRecap(acc),
            }),
          },
          { role: 'user', content: '只输出 JSON 账本，不写解释。' },
        ],
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        ...(options.sampling === undefined ? {} : { sampling: options.sampling }),
      });
      tokensIn = result.usage.tokensIn;
      tokensOut = result.usage.tokensOut;
      parsed = parseSequelRecapOutput(result.text, { from, to }, { finishReason: result.finishReason });
    } catch (error) {
      errorCode = codeOf(error);
    }
    const receipt: SequelStepReceipt = {
      step: 'recap',
      chapterFrom: from,
      chapterTo: to,
      status: parsed === null ? 'failed' : 'done',
      items: parsed === null ? 0 : parsed.facts.length + parsed.characters.length,
      tokensIn,
      tokensOut,
      durationMs: Date.now() - startedAt,
      errorCode,
    };
    receipts.push(receipt);
    if (parsed !== null) {
      acc = mergeRecap(acc, parsed);
      await options.onBatch?.(acc, receipt);
    }
  }
  return { recap: acc ?? EMPTY_RECAP, receipts, aborted: false };
}

/** 模板变量渲染：这里只做替换，严格的层模板渲染仍走 prompt-kit。 */
function render(template: string, vars: Record<string, string | number>): string {
  let out = template;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(`{{${key}}}`).join(String(value));
  }
  return out;
}
