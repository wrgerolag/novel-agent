/**
 * D3：检测词典与提示词清单分离 + 个人词表回炼。
 *
 * 为什么要分离：`L5_RULES` 一份数据同时服务「渲染提示词」与「检测词表」，
 * 提示词说 8 条、检测查 25 条——作者会被**没被告知**的规则扣分。
 * 提示词求「少而可执行」（留在 prompt-kit），检测求「全而可回归」（这里 + 作品词表）。
 *
 * 本文件的职责边界（纯函数，不碰库不碰模型）：
 * - `proposePersonalLexicon`：从「AI 稿 → 作者合并稿」的段级 diff 回炼候选短语
 *   （删了 ≥3 次、删除率 ≥80% 才配候选；被作者反复加回的进反向证据）；
 * - `buildDetectorLexicon`：把 builtin / preset / personal 三路词源合并成检测词表，
 *   并明确「未确认的个人条目只 hint 不 gate」。
 *
 * 口径版本：`personal-lexicon-v1`。改抽取规则必须升版本，否则跨作品统计不可比。
 */
'use strict';

export const PERSONAL_LEXICON_VERSION = 'personal-lexicon-v1' as const;

/** 候选门槛：同一短语被删满这么多次才值得打扰作者。 */
export const PERSONAL_PROPOSE_MIN_DELETED = 3;
/** 删除率门槛：被删次数 /（被删 + 在作者稿里仍出现）≥ 0.8。 */
export const PERSONAL_PROPOSE_MIN_RATE = 0.8;
/** 反向门槛：被作者加回满这么多次 → 建议豁免而不是删。 */
export const PERSONAL_EXEMPT_MIN_KEPT = 3;

/** 候选片段长度（字）：2–6 字。1 字误伤面太大，7 字以上多半是整句改写而不是套话。 */
const PHRASE_MIN = 2;
const PHRASE_MAX = 6;
/** 例句上限：只留证据，不存全文。 */
const SAMPLE_MAX = 3;

export interface DeletionPair {
  /** 被作者删/改掉的 AI 段。 */
  readonly deleted: string;
  /** 作者改后的段（可能为空 = 整段删除）。 */
  readonly replacement: string;
  /** 出处（章号），只用于例句展示。 */
  readonly chapterNo: number | null;
}

export interface PersonalProposal {
  readonly phrase: string;
  readonly deletedCount: number;
  readonly keptCount: number;
  readonly deletionRate: number;
  /** 'propose' = 删除率达标，建议进零容忍；'exempt' = 作者反复加回，建议豁免。 */
  readonly kind: 'propose' | 'exempt';
  readonly samples: readonly { readonly chapterNo: number | null; readonly excerpt: string }[];
}

/** 段级切分：与 core-domain diff-stats 的段口径一致（非空行即一段）。 */
function splitSegments(body: string): string[] {
  return body
    .split(/\n+/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '');
}

/**
 * 段级 LCS 对齐后，把「AI 有、作者稿没有」的段和它位置对应的改后段配成对。
 * 数量对不上时截断——对不齐的尾部宁可丢证据，不能张冠李戴。
 */
export function alignDeletionPairs(aiBody: string, humanBody: string): DeletionPair[] {
  const aiSegments = splitSegments(aiBody);
  const humanSegments = splitSegments(humanBody);
  const n = aiSegments.length;
  const m = humanSegments.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      dp[i]![j] =
        aiSegments[i - 1] === humanSegments[j - 1]
          ? (dp[i - 1]![j - 1] ?? 0) + 1
          : Math.max(dp[i - 1]![j] ?? 0, dp[i]![j - 1] ?? 0);
    }
  }
  // 回溯出「被删段」序列与「新增段」序列（保持各自顺序）
  const deleted: string[] = [];
  const inserted: string[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (aiSegments[i - 1] === humanSegments[j - 1]) {
      i -= 1;
      j -= 1;
    } else if ((dp[i - 1]![j] ?? 0) >= (dp[i]![j - 1] ?? 0)) {
      deleted.unshift(aiSegments[i - 1] as string);
      i -= 1;
    } else {
      inserted.unshift(humanSegments[j - 1] as string);
      j -= 1;
    }
  }
  while (i > 0) {
    deleted.unshift(aiSegments[i - 1] as string);
    i -= 1;
  }
  while (j > 0) {
    inserted.unshift(humanSegments[j - 1] as string);
    j -= 1;
  }
  const pairs: DeletionPair[] = [];
  const count = Math.min(deleted.length, inserted.length);
  for (let k = 0; k < count; k += 1) {
    pairs.push({
      deleted: deleted[k] as string,
      replacement: inserted[k] as string,
      chapterNo: null,
    });
  }
  // 整段被删（没有对应改后段）也算证据：replacement 为空串
  for (let k = count; k < deleted.length; k += 1) {
    pairs.push({ deleted: deleted[k] as string, replacement: '', chapterNo: null });
  }
  return pairs;
}

/** 归一化：去标点空白。套话匹配不看标点。 */
function normalize(text: string): string {
  return text.replace(/[\s，。！？；：、“”‘’「」『』（）()《》—…·]/gu, '');
}

/** 文本里出现的 2–6 字片段集合（滑窗，已归一化）。 */
function gramSet(text: string): Set<string> {
  const normalized = normalize(text);
  const grams = new Set<string>();
  for (let size = PHRASE_MIN; size <= PHRASE_MAX; size += 1) {
    for (let start = 0; start + size <= normalized.length; start += 1) {
      grams.add(normalized.slice(start, start + size));
    }
  }
  return grams;
}

export interface DeletionEvidence {
  /** 该短语被删的总次数（跨章累加前的单章计数）。 */
  count: number;
  /** 例句（最多 3 条），只做展示。 */
  samples: string[];
}

/**
 * 回炼核心：一对「被删段 / 改后段」里，被删段有而改后段没有的片段 = 被删一次；
 * 反之（改后段有、被删段没有）= 被作者加回一次。
 * 返回短语 → 证据计数与例句。聚合由调用方跨章累加。
 */
export function collectDeletionEvidence(
  pairs: readonly DeletionPair[],
): { deleted: Map<string, DeletionEvidence>; kept: Map<string, number> } {
  const deleted = new Map<string, DeletionEvidence>();
  const kept = new Map<string, number>();
  for (const pair of pairs) {
    const before = gramSet(pair.deleted);
    const after = gramSet(pair.replacement);
    for (const gram of before) {
      if (!after.has(gram)) {
        const entry = deleted.get(gram) ?? { count: 0, samples: [] };
        entry.count += 1;
        if (entry.samples.length < SAMPLE_MAX && pair.deleted.length >= 12) {
          entry.samples.push(pair.deleted.slice(0, 60));
        }
        deleted.set(gram, entry);
      }
    }
    for (const gram of after) {
      if (!before.has(gram)) kept.set(gram, (kept.get(gram) ?? 0) + 1);
    }
  }
  return { deleted, kept };
}

/**
 * 跨章聚合出提案：
 * - 删除 ≥3 次且删除率 ≥80% → `propose`（建议进零容忍）；
 * - 被加回 ≥3 次 → `exempt`（建议豁免：作者可能就是爱这么写，门禁别扣）。
 *
 * 注意反向优先：一个短语同时满足两条时按 exempt 报——
 * 「作者反复加回」是比「模型爱写」更强的信号。
 */
export function aggregateProposals(
  evidence: { deleted: Map<string, DeletionEvidence>; kept: Map<string, number> },
): PersonalProposal[] {
  const out: PersonalProposal[] = [];
  for (const [phrase, entry] of evidence.deleted) {
    const keptCount = evidence.kept.get(phrase) ?? 0;
    const total = entry.count + keptCount;
    const rate = total === 0 ? 0 : entry.count / total;
    if (keptCount >= PERSONAL_EXEMPT_MIN_KEPT) {
      out.push({
        phrase,
        deletedCount: entry.count,
        keptCount,
        deletionRate: Math.round(rate * 1000) / 1000,
        kind: 'exempt',
        samples: entry.samples.map((excerpt) => ({ chapterNo: null, excerpt })),
      });
      continue;
    }
    if (entry.count >= PERSONAL_PROPOSE_MIN_DELETED && rate >= PERSONAL_PROPOSE_MIN_RATE) {
      out.push({
        phrase,
        deletedCount: entry.count,
        keptCount,
        deletionRate: Math.round(rate * 1000) / 1000,
        kind: 'propose',
        samples: entry.samples.map((excerpt) => ({ chapterNo: null, excerpt })),
      });
    }
  }
  return out.sort(
    (left, right) =>
      right.deletedCount - left.deletedCount || right.deletionRate - left.deletionRate,
  );
}

/**
 * 单章入口：AI 稿 vs 作者合并稿 → 提案数组。调用方跨章累加同名提案再入库。
 * 传入 `chapterNo` 只为将来例句定位留位；当前段对齐不携带章号。
 */
export function proposePersonalLexicon(aiBody: string, humanBody: string): PersonalProposal[] {
  if (aiBody.trim() === '' || humanBody.trim() === '') return [];
  const pairs = alignDeletionPairs(aiBody, humanBody);
  if (pairs.length === 0) return [];
  return aggregateProposals(collectDeletionEvidence(pairs));
}

// ── 检测词表合并（builtin / preset / personal 三源一表）──────────────

export type LexiconSource = 'builtin' | 'preset' | 'personal';

export interface DetectorEntry {
  /** 三源统一命名：`builtin:<短语>` / `preset:<预设id>:<短语>` / `personal:<短语>`。 */
  readonly id: string;
  readonly phrase: string;
  readonly tier: 'zero' | 'density' | 'exempt';
  readonly source: LexiconSource;
  /** personal 专用：作者是否确认过。未确认的只 hint，不计 gate。 */
  readonly confirmed: boolean;
}

export interface DetectorLexiconInput {
  /** builtin 零容忍短语（prompt-kit `styleGuardForWorkSetting().zero`）。 */
  readonly builtinZero: readonly string[];
  /** builtin 密度词（prompt-kit `styleGuardForWorkSetting().density`）。 */
  readonly builtinDensity: readonly { readonly phrase: string }[];
  /** 预设专属禁词（如古言流的现代词）。 */
  readonly presetZero?: readonly string[];
  /** 作品个人词表（`style_personal_lexicon` 全量行）。 */
  readonly personal?: readonly {
    readonly phrase: string;
    readonly tier: 'zero' | 'density' | 'exempt';
    readonly status: 'proposed' | 'confirmed' | 'dismissed';
  }[];
}

export interface DetectorLexicon {
  /** 参与 gate 的零容忍短语。 */
  readonly zero: readonly DetectorEntry[];
  /** 参与密度统计的词表。 */
  readonly density: readonly DetectorEntry[];
  /** 豁免短语：从任何 gate 词表里剔除（作者的习惯用语）。 */
  readonly exempt: readonly string[];
  /**
   * 未确认的个人候选：**只记 hint、不计 gate**。
   * 命中数照算（给「要不要确认」提供依据），但不改变门禁判级。
   */
  readonly pendingHints: readonly DetectorEntry[];
}

/** 三源合并。同短语个人 > 预设 > 内置（作者的意思压过预设，预设压过通用清单）。 */
export function buildDetectorLexicon(input: DetectorLexiconInput): DetectorLexicon {
  const exemptPhrases = new Set<string>();
  for (const item of input.personal ?? []) {
    if (item.tier === 'exempt' && item.status === 'confirmed') exemptPhrases.add(item.phrase);
  }

  const zero: DetectorEntry[] = [
    ...input.builtinZero
      .filter((phrase) => !exemptPhrases.has(phrase))
      .map((phrase): DetectorEntry => ({ id: `builtin:${phrase}`, phrase, tier: 'zero', source: 'builtin', confirmed: true })),
    ...(input.presetZero ?? [])
      .filter((phrase) => !exemptPhrases.has(phrase))
      .map((phrase): DetectorEntry => ({ id: `preset:${phrase}`, phrase, tier: 'zero', source: 'preset', confirmed: true })),
    ...(input.personal ?? [])
      .filter((item) => item.tier === 'zero' && item.status === 'confirmed' && !exemptPhrases.has(item.phrase))
      .map((item): DetectorEntry => ({ id: `personal:${item.phrase}`, phrase: item.phrase, tier: 'zero', source: 'personal', confirmed: true })),
  ];

  const density: DetectorEntry[] = [
    ...input.builtinDensity
      .filter((item) => !exemptPhrases.has(item.phrase))
      .map((item): DetectorEntry => ({ id: `builtin:${item.phrase}`, phrase: item.phrase, tier: 'density', source: 'builtin', confirmed: true })),
    ...(input.personal ?? [])
      .filter((item) => item.tier === 'density' && item.status === 'confirmed' && !exemptPhrases.has(item.phrase))
      .map((item): DetectorEntry => ({ id: `personal:${item.phrase}`, phrase: item.phrase, tier: 'density', source: 'personal', confirmed: true })),
  ];

  const pendingHints: DetectorEntry[] = (input.personal ?? [])
    .filter((item) => item.status === 'proposed' && item.tier !== 'exempt')
    .map((item): DetectorEntry => ({ id: `personal:${item.phrase}`, phrase: item.phrase, tier: item.tier, source: 'personal', confirmed: false }));

  return { zero, density, exempt: [...exemptPhrases], pendingHints };
}
