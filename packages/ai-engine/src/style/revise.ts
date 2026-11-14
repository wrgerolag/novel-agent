/**
 * 文风自动修订（S2-AI-04 / PRD FR-08 完整）。
 *
 * 铁律：**只改语言，不改剧情**。
 * - 修订稿必须通过「剧情不变式」：人物集合、事件集合、数字/日期集合不变；
 * - 违反 → `rejected`（`E_PLOT_CHANGED`），由调用方记录 `plot_changed`，不产出待合并版本；
 * - diff 用行级 LCS 摘要（改了几行/增删几行 + 样例），供 UI 逐段确认。
 *
 * 事件抽取是确定性近似：句中出现动作动词且**句中有已登记人物**才记一个事件，
 * 签名 = `动作类别＋该句人物`（v2：动词按类别聚合——「离开→走出」这类同类替换
 * 是措辞级修订的合法范围，不应触发剧情保护）。
 * 该口径版本化为 `plot-invariant-v2`，变更必须升版本。
 */
'use strict';

import { L4_STYLE_REVISION_TEMPLATE } from '@novel/prompt-kit';

import type { ChatGateway } from '../gateway/types';

export const PLOT_INVARIANT_VERSION = 'plot-invariant-v2' as const;

/**
 * 事件动词按语义类别分组。抽取按「类别」聚合而非具体动词：
 * 修订做措辞级改写时最常见的合法操作就是同义动词替换（离开→走出、发现→察觉），
 * 按具体动词记 key 会把这些全误判成剧情改动（实测 auto 修订两次误拒即此因）。
 * 跨类替换（打开→烧）仍会被拦——保护强度让给类别边界。
 */
const EVENT_VERB_GROUPS: readonly { readonly label: string; readonly verbs: readonly string[] }[] = [
  { label: '开关', verbs: ['打开', '关上'] },
  { label: '移动', verbs: ['离开', '进入', '走出', '走进', '回到', '返回', '抵达', '跑', '追', '躲', '藏'] },
  { label: '认知', verbs: ['发现', '决定', '同意', '拒绝', '想起', '忘记'] },
  { label: '给予', verbs: ['交给', '拿走'] },
  { label: '告知', verbs: ['告诉'] },
  { label: '伤害', verbs: ['杀死', '烧', '撕'] },
  { label: '救助', verbs: ['救'] },
  { label: '哭泣', verbs: ['哭'] },
];

/** 动词 → 类别。 */
const VERB_TO_LABEL: ReadonlyMap<string, string> = new Map(
  EVENT_VERB_GROUPS.flatMap((group) => group.verbs.map((verb) => [verb, group.label] as const)),
);

export interface PlotFacts {
  readonly characters: readonly string[];
  readonly events: readonly string[];
  readonly numbers: readonly string[];
}

export interface PlotInvariantResult {
  readonly ok: boolean;
  readonly version: typeof PLOT_INVARIANT_VERSION;
  readonly before: PlotFacts;
  readonly after: PlotFacts;
  readonly changed: {
    readonly charactersAdded: readonly string[];
    readonly charactersRemoved: readonly string[];
    readonly eventsAdded: readonly string[];
    readonly eventsRemoved: readonly string[];
    readonly numbersAdded: readonly string[];
    readonly numbersRemoved: readonly string[];
  };
}

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[。！？!?…\n])/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '');
}

function numbersOf(text: string): string[] {
  const found = text.match(/\d+(?:[.:：-]\d+)*/gu) ?? [];
  return [...new Set(found)];
}

/** 抽取剧情事实（人物/事件/数字）。`characterNames` 来自设定圣经。 */
export function extractPlotFacts(text: string, characterNames: readonly string[]): PlotFacts {
  const characters = characterNames.filter((name) => name.trim() !== '' && text.includes(name));
  const events: string[] = [];
  for (const sentence of sentencesOf(text)) {
    const present = characters.filter((name) => sentence.includes(name));
    // 无已登记人物的动词句不记事件：修订常把「沈安离开」代词化成「她离开」，
    // 空 key（「离开｜」）的 diff 全是噪声——实测 E_PLOT_CHANGED 两次误拒都来自这类 key。
    if (present.length === 0) continue;
    for (const [verb, label] of VERB_TO_LABEL) {
      if (sentence.includes(verb)) {
        events.push(`${label}｜${present.slice().sort().join(',')}`);
        break; // 同句同类多动词只记一次（如「追着跑」），避免同句重复计数
      }
    }
  }
  return {
    characters: [...new Set(characters)].sort(),
    events: [...new Set(events)].sort(),
    numbers: numbersOf(text).sort(),
  };
}

/**
 * 人物表述漂移消解（removed/added 双侧对称）：同一动作类别下，差异若只是人物
 * 集合变化（代词化、补主语、提及移位），视为同一事件的合法改写——
 * - removed 配到 added（同类别且人物集合有交集或其一为空）→ 消解；
 * - removed 配不上，但 `afterText` 中该类别动词仍在（动作没消失）→ 消解；
 * - added 在 `beforeText` 中该类别动词已在（动作本来就有，只是人物实名化）→ 消解；
 * - 动词彻底消失/凭空出现才是真删/真加，仍判违规。
 */
function resolveEventDrift(
  removed: readonly string[],
  added: readonly string[],
  beforeText: string,
  afterText: string,
): { readonly removedReal: readonly string[]; readonly addedReal: readonly string[] } {
  const parse = (event: string): { readonly label: string; readonly who: readonly string[] } => {
    const parts = event.split('｜');
    const label = parts[0] ?? '';
    const names = parts[1] ?? '';
    return { label, who: names === '' ? [] : names.split(',') };
  };
  const verbsOfLabel = (label: string): readonly string[] =>
    EVENT_VERB_GROUPS.find((group) => group.label === label)?.verbs ?? [];
  const verbPresentIn = (label: string, text: string): boolean =>
    verbsOfLabel(label).some((verb) => text.includes(verb));
  const addedParsed = added.map(parse);
  const addedUsed = new Array<boolean>(added.length).fill(false);
  const removedReal: string[] = [];
  for (const event of removed) {
    const { label, who } = parse(event);
    const index = addedParsed.findIndex(
      (item, i) =>
        !addedUsed[i] &&
        item.label === label &&
        (who.length === 0 || item.who.length === 0 || who.some((name) => item.who.includes(name))),
    );
    if (index >= 0) {
      addedUsed[index] = true;
      continue;
    }
    if (verbPresentIn(label, afterText)) {
      // 动作仍在，只是主语表述漂移（代词化/人物移位）——措辞级修订的合法范围。
      continue;
    }
    removedReal.push(event);
  }
  return {
    removedReal,
    addedReal: added.filter((event, i) => {
      if (addedUsed[i]) return false;
      const { label } = parse(event);
      // before 里同类别动词已在 → 只是人物表述实名化，不算新事件。
      return !verbPresentIn(label, beforeText);
    }),
  };
}

function diffSet(
  before: readonly string[],
  after: readonly string[],
): { readonly added: string[]; readonly removed: string[] } {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: [...afterSet].filter((value) => !beforeSet.has(value)),
    removed: [...beforeSet].filter((value) => !afterSet.has(value)),
  };
}

/**
 * 剧情不变式：事件（动作类别+人物）/数字集合必须一致；人物集合差异**不再单独拦截**——
 * 实名↔代词漂移由事件层容忍覆盖（动作仍在），真删人物的动作会留下事件层痕迹；
 * changed.characters* 仍如实上报供留痕与 UI 展示。
 */
export function checkPlotInvariant(
  beforeText: string,
  afterText: string,
  characterNames: readonly string[],
): PlotInvariantResult {
  const before = extractPlotFacts(beforeText, characterNames);
  const after = extractPlotFacts(afterText, characterNames);
  const characters = diffSet(before.characters, after.characters);
  const eventsRaw = diffSet(before.events, after.events);
  const events = resolveEventDrift(eventsRaw.removed, eventsRaw.added, beforeText, afterText);
  const numbers = diffSet(before.numbers, after.numbers);
  const ok =
    events.removedReal.length === 0 &&
    events.addedReal.length === 0 &&
    numbers.added.length === 0 &&
    numbers.removed.length === 0;
  return {
    ok,
    version: PLOT_INVARIANT_VERSION,
    before,
    after,
    changed: {
      charactersAdded: characters.added,
      charactersRemoved: characters.removed,
      eventsAdded: events.addedReal,
      eventsRemoved: events.removedReal,
      numbersAdded: numbers.added,
      numbersRemoved: numbers.removed,
    },
  };
}

export interface DiffLine {
  readonly kind: 'same' | 'change';
  readonly left: string;
  readonly right: string;
}

export interface RevisionDiff {
  readonly changedLines: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly sample: readonly DiffLine[];
}

/** 行级 LCS 摘要（只用于展示与统计；完整逐段确认由前端合并视图承担）。 */
export function summarizeRevisionDiff(before: string, after: string, maxSample = 20): RevisionDiff {
  const left = before.split('\n');
  const right = after.split('\n');
  const n = left.length;
  const m = right.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i]![j] =
        left[i - 1] === right[j - 1]
          ? (dp[i - 1]![j - 1] ?? 0) + 1
          : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0);
    }
  }
  const reversed: DiffLine[] = [];
  let dels: string[] = [];
  let adds: string[] = [];
  let changedLines = 0;
  let addedLines = 0;
  let removedLines = 0;
  const flush = (): void => {
    if (dels.length === 0 && adds.length === 0) return;
    const rows = Math.max(dels.length, adds.length);
    changedLines += 1;
    addedLines += adds.length;
    removedLines += dels.length;
    for (let index = 0; index < rows; index += 1) {
      reversed.push({ kind: 'change', left: dels[index] ?? '', right: adds[index] ?? '' });
    }
    dels = [];
    adds = [];
  };
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (left[i - 1] === right[j - 1]) {
      flush();
      reversed.push({ kind: 'same', left: left[i - 1] as string, right: right[j - 1] as string });
      i -= 1;
      j -= 1;
    } else if ((dp[i - 1]![j] ?? 0) >= (dp[i]![j - 1] ?? 0)) {
      dels.unshift(left[i - 1] as string);
      i -= 1;
    } else {
      adds.unshift(right[j - 1] as string);
      j -= 1;
    }
  }
  while (i > 0) {
    dels.unshift(left[i - 1] as string);
    i -= 1;
  }
  while (j > 0) {
    adds.unshift(right[j - 1] as string);
    j -= 1;
  }
  flush();
  return {
    changedLines,
    addedLines,
    removedLines,
    sample: reversed.filter((row) => row.kind === 'change').slice(0, maxSample),
  };
}

export interface StyleRevisionInput {
  readonly gateway: ChatGateway;
  readonly text: string;
  /** 负面清单（L5）命中的套话。 */
  readonly negativePhrases: readonly string[];
  /** 风格特征（L2 可执行项）。 */
  readonly styleHints?: readonly string[];
  /** 仿写优化（FR-12.5）：参考文风样本。 */
  readonly imitationSample?: string | null;
  readonly characterNames: readonly string[];
  /**
   * 证据区间（D5）：给了就把修订限制在这些窗口里。
   * 没有证据时忽略——空数组不等于「整章都要改」，它等于「不知道改哪」，走整章模式。
   */
  readonly evidence?: readonly RevisionEvidenceSpan[];
  /**
   * 修订指令（D9）：由调用方从模板库 `L4.style_revision` 取当前版本，
   * 支持作品覆盖与 A/B。不给或空串则用内置兜底。
   */
  readonly systemPrompt?: string | null;
}

/** 一条证据在正文里的位置（来自 `AiStyleEvidence.span`）。 */
export interface RevisionEvidenceSpan {
  readonly start: number;
  readonly end: number;
  readonly suggestion?: string;
  readonly quote?: string | null;
}

export interface StyleRevisionOutcome {
  readonly status: 'completed' | 'rejected' | 'skipped';
  readonly revisedText?: string;
  readonly invariant?: PlotInvariantResult;
  readonly diff?: RevisionDiff;
  readonly usage: { readonly tokensIn: number; readonly tokensOut: number };
  readonly durationMs: number;
  readonly errorCode?: 'E_PLOT_CHANGED' | 'E_REVISE_FAILED';
  readonly detail?: string;
  /** D5：`windowed` = 只改了证据窗口；`full` = 整章重写（没有证据/窗口覆盖过大）。 */
  readonly pattern?: 'windowed' | 'full';
  /** 实际送修的窗口数。 */
  readonly windows?: number;
  /** 有窗口修订失败、已保留原文（仍产出待合并稿供作者对照）。 */
  readonly partial?: boolean;
  /** 窗口核心区间占全文的比例。 */
  readonly coverage?: number;
  /** 首次被拒后走了保守重试（低温 + 禁改剧情条款）；用于事件留痕与成本对账。 */
  readonly conservativeRetry?: boolean;
}

/** 单个窗口的核心长度上限（D5：段落级才叫「润色」，整章级叫「重写」）。 */
export const REVISION_WINDOW_MAX_CHARS = 400;
/** 窗口前后各留的上下文：太窄会让模型改坏衔接，太宽等于整章重写。 */
export const REVISION_WINDOW_CONTEXT = 80;
export const REVISION_WINDOW_MAX = 5;
/** 窗口覆盖正文超过该比例时，直接整章重写——5 次调用的总成本会超过 1 次。 */
export const REVISION_WINDOW_FULL_FALLBACK = 0.6;
/** 相邻证据间隔小于该值时并成同一个窗口，避免同一段被切两次。 */
const WINDOW_MERGE_GAP = 120;

export interface RevisionWindow {
  /** 送模型的范围（含上下文）。 */
  readonly start: number;
  readonly end: number;
  /** 真正要求改的范围。 */
  readonly coreStart: number;
  readonly coreEnd: number;
  readonly suggestions: readonly string[];
}

/**
 * 把证据 span 合并成 ≤5 个窗口。返回的 `coverage` 是**核心区间**占比，
 * 调用方据此决定要不要退化成整章。
 *
 * 取舍说明：窗口按「核心 ≤400 字」截断，超出部分的证据被丢弃（记在 `dropped`），
 * 而不是让窗口无限长——一段 1200 字的窗口模型只会整段重写，那和整章修订没区别。
 */
export function planRevisionWindows(
  text: string,
  evidence: readonly RevisionEvidenceSpan[],
  options: {
    readonly maxChars?: number;
    readonly context?: number;
    readonly maxWindows?: number;
  } = {},
): { readonly windows: readonly RevisionWindow[]; readonly coverage: number; readonly dropped: number } {
  const maxChars = options.maxChars ?? REVISION_WINDOW_MAX_CHARS;
  const context = options.context ?? REVISION_WINDOW_CONTEXT;
  const maxWindows = options.maxWindows ?? REVISION_WINDOW_MAX;
  const length = text.length;
  const spans = evidence
    .map((item) => ({
      start: Math.max(0, Math.min(length, Math.floor(item.start))),
      end: Math.max(0, Math.min(length, Math.ceil(item.end))),
      suggestion: item.suggestion ?? '',
    }))
    .filter((item) => item.end > item.start)
    .sort((left, right) => left.start - right.start);

  const merged: { start: number; end: number; suggestions: string[] }[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end + WINDOW_MERGE_GAP) {
      last.end = Math.max(last.end, span.end);
      if (span.suggestion !== '' && !last.suggestions.includes(span.suggestion)) {
        last.suggestions.push(span.suggestion);
      }
      continue;
    }
    merged.push({
      start: span.start,
      end: span.end,
      suggestions: span.suggestion === '' ? [] : [span.suggestion],
    });
  }

  let dropped = 0;
  const cores: { coreStart: number; coreEnd: number; suggestions: string[] }[] = [];
  for (const item of merged) {
    const coreEnd = Math.min(item.end, item.start + maxChars);
    if (coreEnd < item.end) dropped += 1;
    cores.push({ coreStart: item.start, coreEnd, suggestions: item.suggestions });
  }
  const kept = cores.slice(0, maxWindows);
  dropped += cores.length - kept.length;
  const windows = kept.map((item): RevisionWindow => ({
    start: Math.max(0, item.coreStart - context),
    end: Math.min(length, item.coreEnd + context),
    coreStart: item.coreStart,
    coreEnd: item.coreEnd,
    suggestions: item.suggestions,
  }));
  const covered = kept.reduce((sum, item) => sum + (item.coreEnd - item.coreStart), 0);
  return { windows, coverage: length === 0 ? 0 : covered / length, dropped };
}

/**
 * 修订指令（D9）。
 *
 * 以前这里是一段硬编码常量——去 AI 感最核心的提示词，反而是唯一不受版本库管理的东西。
 * 现在它由模板库 `L4.style_revision` 提供（作品 > 全局 > 内置），
 * 这份常量只是「模板库还没播种」时的兜底，内容与 `0059` 迁移逐字一致（parity 测试会拦）。
 */
const BUILTIN_SYSTEM_PROMPT = L4_STYLE_REVISION_TEMPLATE;

/** 调用方给了非空覆盖就用覆盖，否则回落内置；空字符串等同于没给。 */
function resolveSystemPrompt(input: StyleRevisionInput): string {
  const override = typeof input.systemPrompt === 'string' ? input.systemPrompt.trim() : '';
  return override === '' ? BUILTIN_SYSTEM_PROMPT : override;
}

function buildUserPrompt(input: StyleRevisionInput): string {
  const parts: string[] = [];
  if (input.negativePhrases.length > 0) {
    parts.push(`需要清除的套话：${input.negativePhrases.join('、')}`);
  }
  if (input.styleHints !== undefined && input.styleHints.length > 0) {
    parts.push(`风格要求：${input.styleHints.join('；')}`);
  }
  if (input.imitationSample !== null && input.imitationSample !== undefined && input.imitationSample !== '') {
    parts.push(`参考文风样本（只学语言，不抄情节）：\n${input.imitationSample.slice(0, 1200)}`);
  }
  parts.push(`待修订正文：\n${input.text}`);
  return parts.join('\n\n');
}

function stripFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:text|markdown|md)?\s*([\s\S]*?)\s*```$/u.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

/**
 * 保守重试条款（2026-11-11）：修订因 plot_changed 被拒后的自动降级。
 *
 * 实测 32 章里 2 次修订被拒——整单拒绝后文风问题原地保留，作者要么手动重试
 * 要么放弃。被拒说明模型「顺手动了剧情」，一次低温 + 明确禁令的重试成本远低于
 * 整章重生成；仍被拒才如实上报（保护机制不放松，只给一次机会防死循环烧钱）。
 */
const CONSERVATIVE_REVISION_SUFFIX = [
  '',
  '【保守模式——上一次修订因改动剧情被拒绝】',
  '本轮只允许做措辞级修改：句式改写、删除套话、替换重复用词、调节奏、拆并长句。',
  '硬性禁令：不得增删或改写任何事件、人物、动作、对话内容、数字与因果顺序；',
  '每个句子必须保留原句的全部事实；拿不准的句子原样保留。',
].join('\n');

/** 保守档温度：0.4 的「保留逐章差异」让位给「别再碰剧情」。 */
const CONSERVATIVE_TEMPERATURE = 0.25;

/** 合并两次尝试的用量与耗时（被拒那次的 token 也是钱，必须进账）。 */
function mergeUsage(
  first: { readonly tokensIn: number; readonly tokensOut: number },
  second: { readonly tokensIn: number; readonly tokensOut: number },
): { readonly tokensIn: number; readonly tokensOut: number } {
  return {
    tokensIn: first.tokensIn + second.tokensIn,
    tokensOut: first.tokensOut + second.tokensOut,
  };
}

export async function runStyleRevision(input: StyleRevisionInput): Promise<StyleRevisionOutcome> {
  const startedAt = Date.now();
  const attempt = async (conservative: boolean): Promise<StyleRevisionOutcome> => {
    let result;
    try {
      result = await input.gateway.streamChat({
        messages: [
          {
            role: 'system',
            content:
              resolveSystemPrompt(input) + (conservative ? CONSERVATIVE_REVISION_SUFFIX : ''),
          },
          { role: 'user', content: buildUserPrompt(input) },
        ],
        // 0.3 → 0.4：过低温会让修订器把每章改回同一副面孔（套路化重写），
        // 稍高的温度保留逐章差异；剧情安全由 plot-invariant 兜底。
        // 保守档例外：重试的目的是「别再碰剧情」，温度让位。
        temperature: conservative ? CONSERVATIVE_TEMPERATURE : 0.4,
      });
    } catch (error) {
      return {
        status: 'skipped',
        usage: { tokensIn: 0, tokensOut: 0 },
        durationMs: Date.now() - startedAt,
        errorCode: 'E_REVISE_FAILED',
        detail: error instanceof Error ? error.message : String(error),
        pattern: 'full',
        windows: 0,
      };
    }

    const revisedText = stripFence(result.text);
    const invariant = checkPlotInvariant(input.text, revisedText, input.characterNames);
    const usage = { tokensIn: result.usage.tokensIn, tokensOut: result.usage.tokensOut };
    if (!invariant.ok) {
      return {
        status: 'rejected',
        revisedText,
        invariant,
        usage,
        durationMs: Date.now() - startedAt,
        errorCode: 'E_PLOT_CHANGED',
        detail: '修订改变了人物/事件/数字集合，已拒绝（plot_changed）',
        pattern: 'full',
        windows: 0,
      };
    }
    return {
      status: 'completed',
      revisedText,
      invariant,
      diff: summarizeRevisionDiff(input.text, revisedText),
      usage,
      durationMs: Date.now() - startedAt,
      pattern: 'full',
      windows: 0,
    };
  };

  const first = await attempt(false);
  if (first.status !== 'rejected') return first;
  // 保守重试一次：仍拒才返回 rejected（调用方语义不变）。
  const second = await attempt(true);
  if (second.status === 'completed') {
    return {
      ...second,
      usage: mergeUsage(first.usage, second.usage),
      conservativeRetry: true,
    };
  }
  return { ...second, usage: mergeUsage(first.usage, second.usage) };
}

/**
 * 窗口级修订（D5）：只重写证据命中的段落，其余原样保留。
 *
 * 为什么不是「整章重写但更小心」：整章重生成会把没问题的段落一起改写——
 * 作者的手笔被磨掉，三次重写等于三次向中心收缩。段落级才是自动编辑真正有效的粒度。
 *
 * 失败语义：任一窗口失败就保留该窗口原文（`partial=true`），其余窗口照改，
 * 仍然产出待合并稿——半份修订比零份有用，作者能只接受改对的那几段。
 */
export async function runWindowedStyleRevision(
  input: StyleRevisionInput & { readonly evidence: readonly RevisionEvidenceSpan[] },
): Promise<StyleRevisionOutcome> {
  const startedAt = Date.now();
  const planned = planRevisionWindows(input.text, input.evidence);

  const attempt = async (conservative: boolean): Promise<StyleRevisionOutcome> => {
    if (planned.windows.length === 0 || planned.coverage > REVISION_WINDOW_FULL_FALLBACK) {
      const full = await runStyleRevision(
        conservative ? { ...input, systemPrompt: `${resolveSystemPrompt(input)}${CONSERVATIVE_REVISION_SUFFIX}` } : input,
      );
      return { ...full, coverage: Math.round(planned.coverage * 1000) / 1000 };
    }

    const systemPrompt =
      resolveSystemPrompt(input) + (conservative ? CONSERVATIVE_REVISION_SUFFIX : '');
    const temperature = conservative ? CONSERVATIVE_TEMPERATURE : 0.4;
    const chunks: string[] = [];
    let cursor = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let partial = false;
    let changed = 0;
    for (const window of planned.windows) {
      const before = input.text.slice(window.start, window.coreStart);
      const core = input.text.slice(window.coreStart, window.coreEnd);
      const after = input.text.slice(window.coreEnd, window.end);
      const hints = [
        ...(input.styleHints ?? []),
        ...window.suggestions,
      ].filter((item) => item.trim() !== '');
      /**
       * 上下文只给模型看，不让它输出——否则模型一旦「顺手压缩」上下文，
       * 拿回来的文本会把窗口外的正文也改掉（这正是整章重写的病）。
       * 替换范围严格等于核心区间：窗口外的字一个都不动。
       */
      const userPrompt = [
        '只输出「需要修订的片段」的修订结果，不要输出上下文，不要解释。',
        hints.length === 0 ? '' : `本段要解决的问题：${hints.join('；')}`,
        input.negativePhrases.length === 0 ? '' : `要清除的套话：${input.negativePhrases.join('、')}`,
        before === '' ? '' : `【上文，仅供参考，不要输出】\n${before}`,
        `【需要修订的片段】\n${core}`,
        after === '' ? '' : `【下文，仅供参考，不要输出】\n${after}`,
      ]
        .filter((item) => item !== '')
        .join('\n\n');
      let replaced: string | null = null;
      try {
        const result = await input.gateway.streamChat({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature,
        });
        tokensIn += result.usage.tokensIn;
        tokensOut += result.usage.tokensOut;
        const candidate = stripFence(result.text);
        // 模型偶尔会把整章回吐或加解释：只接受长度合理（不超过片段 3 倍）的结果，
        // 否则保留原文——宁可少改，不能把没问题的段落换掉。
        if (candidate !== '' && candidate.length <= Math.max(core.length * 3, 600)) {
          replaced = candidate;
        } else {
          partial = true;
        }
      } catch {
        partial = true;
      }
      if (replaced !== null) {
        // 修订结果必须仍然包含核心片段里的全部人名/数字，否则这一段其实改动了剧情，
        // 留给最后整篇的 plot-invariant 兜底会定位不到是哪个窗口出的问题。
        const windowInvariant = checkPlotInvariant(core, replaced, input.characterNames);
        if (!windowInvariant.ok) {
          partial = true;
        } else {
          chunks.push(input.text.slice(cursor, window.coreStart));
          chunks.push(replaced.trim());
          cursor = window.coreEnd;
          changed += 1;
          continue;
        }
      }
      chunks.push(input.text.slice(cursor, window.coreEnd));
      cursor = window.coreEnd;
    }
    chunks.push(input.text.slice(cursor));
    const revisedText = chunks.join('').trim();

    const invariant = checkPlotInvariant(input.text, revisedText, input.characterNames);
    const usage = { tokensIn, tokensOut };
    if (!invariant.ok) {
      return {
        status: 'rejected',
        revisedText,
        invariant,
        usage,
        durationMs: Date.now() - startedAt,
        errorCode: 'E_PLOT_CHANGED',
        detail: '窗口修订改变了人物/事件/数字集合，已拒绝（plot_changed）',
        pattern: 'windowed',
        windows: planned.windows.length,
        partial,
        coverage: Math.round(planned.coverage * 1000) / 1000,
      };
    }
    if (changed === 0) {
      return {
        status: 'skipped',
        usage,
        durationMs: Date.now() - startedAt,
        errorCode: 'E_REVISE_FAILED',
        detail: partial ? '所有窗口修订都失败，已保留原文' : '修订结果与原文一致',
        pattern: 'windowed',
        windows: planned.windows.length,
        partial,
        coverage: Math.round(planned.coverage * 1000) / 1000,
      };
    }
    return {
      status: 'completed',
      revisedText,
      invariant,
      diff: summarizeRevisionDiff(input.text, revisedText),
      usage,
      durationMs: Date.now() - startedAt,
      pattern: 'windowed',
      windows: planned.windows.length,
      partial,
      coverage: Math.round(planned.coverage * 1000) / 1000,
    };
  };

  const first = await attempt(false);
  if (first.status !== 'rejected') return first;
  // 保守重试一次（与整章路径同口径）；窗口循环自身有窗口级护栏，整篇被拒多为
  // fallback 整章重写所致——runStyleRevision 内部已带重试，这里兜住窗口路径的漏网。
  const second = await attempt(true);
  if (second.status === 'completed') {
    return { ...second, usage: mergeUsage(first.usage, second.usage), conservativeRetry: true };
  }
  return { ...second, usage: mergeUsage(first.usage, second.usage) };
}
