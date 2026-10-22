/**
 * 文风自动修订（S2-AI-04 / PRD FR-08 完整）。
 *
 * 铁律：**只改语言，不改剧情**。
 * - 修订稿必须通过「剧情不变式」：人物集合、事件集合、数字/日期集合不变；
 * - 违反 → `rejected`（`E_PLOT_CHANGED`），由调用方记录 `plot_changed`，不产出待合并版本；
 * - diff 用行级 LCS 摘要（改了几行/增删几行 + 样例），供 UI 逐段确认。
 *
 * 事件抽取是确定性近似：句中出现动作动词即视为一个事件，签名 = `动词＋该句人物`。
 * 该口径版本化为 `plot-invariant-v1`，变更必须升版本。
 */
'use strict';

import type { ChatGateway } from '../gateway/types';

export const PLOT_INVARIANT_VERSION = 'plot-invariant-v1' as const;

const EVENT_VERBS = [
  // 只收**多字且语义明确**的动作词 + 少量不易误伤的单字动词。
  // 单字动词（说/问/看/来/去…）会误命中「毫无疑问」「据说」等固定搭配，宁可少收。
  '打开',
  '关上',
  '离开',
  '进入',
  '发现',
  '决定',
  '同意',
  '拒绝',
  '杀死',
  '交给',
  '拿走',
  '告诉',
  '想起',
  '忘记',
  '救',
  '烧',
  '撕',
  '追',
  '躲',
  '藏',
  '跑',
  '哭',
] as const;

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
    for (const verb of EVENT_VERBS) {
      if (sentence.includes(verb)) {
        events.push(`${verb}｜${present.slice().sort().join(',')}`);
      }
    }
  }
  return {
    characters: [...new Set(characters)].sort(),
    events: [...new Set(events)].sort(),
    numbers: numbersOf(text).sort(),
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

/** 剧情不变式：人物/事件/数字集合必须完全一致。 */
export function checkPlotInvariant(
  beforeText: string,
  afterText: string,
  characterNames: readonly string[],
): PlotInvariantResult {
  const before = extractPlotFacts(beforeText, characterNames);
  const after = extractPlotFacts(afterText, characterNames);
  const characters = diffSet(before.characters, after.characters);
  const events = diffSet(before.events, after.events);
  const numbers = diffSet(before.numbers, after.numbers);
  const ok =
    characters.added.length === 0 &&
    characters.removed.length === 0 &&
    events.added.length === 0 &&
    events.removed.length === 0 &&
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
      eventsAdded: events.added,
      eventsRemoved: events.removed,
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
}

const SYSTEM_PROMPT = [
  '你是小说文风修订器。任务：只改语言表达（删套话、调句长、去重复），**绝不改变剧情**。',
  '硬性约束：',
  '① 不得增删任何事件、动作、因果；② 不得改变人物出场与关系；③ 不得改动数字、日期、地点等事实；',
  '④ 保留原有段落顺序与对话内容；⑤ 只输出修订后的正文，不要解释、不要 markdown 围栏。',
].join('\n');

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

export async function runStyleRevision(input: StyleRevisionInput): Promise<StyleRevisionOutcome> {
  const startedAt = Date.now();
  let result;
  try {
    result = await input.gateway.streamChat({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(input) },
      ],
      temperature: 0.3,
    });
  } catch (error) {
    return {
      status: 'skipped',
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: Date.now() - startedAt,
      errorCode: 'E_REVISE_FAILED',
      detail: error instanceof Error ? error.message : String(error),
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
    };
  }
  return {
    status: 'completed',
    revisedText,
    invariant,
    diff: summarizeRevisionDiff(input.text, revisedText),
    usage,
    durationMs: Date.now() - startedAt,
  };
}
