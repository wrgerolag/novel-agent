/**
 * 大纲候选生成的纯函数（不读库、不调模型）。
 *
 * 候选 = 用户提示词 + 参考书档案/片段 + 上一级已确认大纲，按不同结构策略各生成一份。
 * 本文件只负责：
 * - 把外部材料压成有上限的提示词块；
 * - 把模型输出解析/校验成 OutlineCandidate；
 * - 按层级决定候选章数与输出预算。
 *
 * 存储与模型调用在 authoring/runtime.ts；UI 选择在 outline-candidates 面板。
 */
'use strict';

import type { OutlineCandidate, OutlineChapterInput, OutlineDetailRecord } from '@novel/storage';
import {
  JsonPayloadError,
  candidateSimilarity,
  keyTerms,
  parseJsonPayload,
  stripJsonFence,
} from '@novel/ai-engine';
import { OUTLINE_CANDIDATE_COUNT_MAX, OUTLINE_CANDIDATE_COUNT_MIN, normalizeChapterWordTarget } from '@novel/shared-types';

export const OUTLINE_PROMPT_MAX_CHARS = 4_000;
export const OUTLINE_REFERENCE_DIGEST_MAX_CHARS = 2_400;
export const OUTLINE_REFERENCE_EXCERPTS_MAX_CHARS = 1_800;
export const OUTLINE_PARENT_MAX_CHARS = 2_000;
export const OUTLINE_L2_CHAPTERS_DEFAULT = 20;
export const OUTLINE_L2_CHAPTERS_MAX = 30;
/** 全书章纲的总章数上限（防御：目标字数填错时不至于排到几千章）。分批生成见 `outline-l2.ts`。 */
export const OUTLINE_L2_TOTAL_MAX = 600;
/** 本项目的单章字数口径（与 `L4.outline*` 模板里的 wordTarget 一致）。 */
export const CHAPTER_WORD_TARGET = 4_000;

/** L0 总纲十字段：生成/确认/候选校验共用一份，避免两处漂移。 */
export const L0_REQUIRED_FIELDS = [
  'genre',
  'theme',
  'centralConflict',
  'ending',
  'pov',
  'pacing',
  'lengthTarget',
  'mainCharacters',
  'worldHook',
  'sellingPoint',
] as const;

export type OutlineLevel = 'L0' | 'L1' | 'L2';

export interface OutlineAngle {
  readonly key: string;
  readonly label: string;
  readonly directive: string;
}

export const OUTLINE_ANGLES: readonly OutlineAngle[] = [
  {
    key: 'steady',
    label: '稳健商业向',
    directive: '主线因果链清晰、节奏稳、伏笔可回收，优先可读性与连载稳定性。',
  },
  {
    key: 'conflict',
    label: '冲突前置',
    directive: '尽早让核心冲突产生实际后果，人物选择必须符合其处境与缺陷。',
  },
  {
    key: 'fresh',
    label: '设定辨识度',
    directive: '强化世界观钩子与结构新意；规则必须自洽、可长期展开，不能只靠奇观。',
  },
  {
    key: 'character',
    label: '人物弧光',
    directive: '以主角的缺陷、选择与代价驱动事件，人物转变优先于事件堆叠。',
  },
  {
    key: 'mystery',
    label: '悬疑反转',
    directive: '用信息差与误导推进；所有反转必须提前埋线、结局可回收，不靠巧合。',
  },
];

export interface OutlineReferenceArchive {
  readonly refTitle: string;
  readonly plotSummary: string | null;
  readonly characters: readonly {
    readonly name: string;
    readonly role: string | null;
    readonly identity: string | null;
  }[];
  readonly world: readonly {
    readonly name: string;
    readonly rule: string | null;
  }[];
  readonly styleFeatures: readonly string[];
}

export interface OutlineReferenceExcerpt {
  readonly refTitle: string;
  readonly content: string;
}

function clip(value: string, max: number): string {
  const text = value.trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function normalizeOutlinePrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, OUTLINE_PROMPT_MAX_CHARS);
}

export function pickOutlineAngles(count: number): OutlineAngle[] {
  const normalized = Math.min(
    Math.max(Math.trunc(count), OUTLINE_CANDIDATE_COUNT_MIN),
    OUTLINE_CANDIDATE_COUNT_MAX,
  );
  return OUTLINE_ANGLES.slice(0, normalized);
}

/**
 * 每本参考书压成一段「可借鉴的结构摘要」。
 * 不塞原文样本：候选大纲需要的是剧情结构/人物功能/世界规则，原文段落会诱导照搬。
 */
export function buildReferenceDigest(
  archives: readonly OutlineReferenceArchive[],
  maxChars = OUTLINE_REFERENCE_DIGEST_MAX_CHARS,
): string {
  if (archives.length === 0) return '（本作品未挂载参与中的参考书）';
  const out: string[] = [];
  let used = 0;
  for (const [index, archive] of archives.entries()) {
    const characters = archive.characters
      .slice(0, 8)
      .map((item) => {
        const tags = [item.role, item.identity].filter(nonEmpty).join('/');
        return tags === '' ? item.name : `${item.name}（${tags}）`;
      })
      .join('、');
    const world = archive.world
      .slice(0, 6)
      .map((item) => (nonEmpty(item.rule) ? `${item.name}：${item.rule}` : item.name))
      .join('；');
    const style = archive.styleFeatures.slice(0, 4).join('；');
    const lines = [
      `【参考书 ${String(index + 1)}】《${archive.refTitle}》`,
      nonEmpty(archive.plotSummary) ? `剧情梗概：${clip(archive.plotSummary, 500)}` : null,
      characters === '' ? null : `主要人物：${clip(characters, 420)}`,
      world === '' ? null : `世界规则：${clip(world, 420)}`,
      style === '' ? null : `文风特征：${clip(style, 240)}`,
    ].filter((line): line is string => line !== null);
    const block = lines.join('\n');
    if (used + block.length > maxChars) {
      const remaining = maxChars - used;
      if (remaining > 80) out.push(clip(block, remaining));
      break;
    }
    out.push(block);
    used += block.length + 2;
  }
  return out.length === 0 ? '（参考书档案为空）' : out.join('\n\n');
}

export function buildReferenceExcerpts(
  excerpts: readonly OutlineReferenceExcerpt[],
  maxChars = OUTLINE_REFERENCE_EXCERPTS_MAX_CHARS,
): string {
  if (excerpts.length === 0) return '（无）';
  const out: string[] = [];
  let used = 0;
  for (const [index, excerpt] of excerpts.entries()) {
    const block = `【片段 ${String(index + 1)} · 《${excerpt.refTitle}》】\n${clip(excerpt.content, 360)}`;
    if (used + block.length > maxChars) {
      const remaining = maxChars - used;
      if (remaining > 80) out.push(clip(block, remaining));
      break;
    }
    out.push(block);
    used += block.length + 2;
  }
  return out.length === 0 ? '（无）' : out.join('\n\n');
}

export function buildCurrentOutlineText(
  outline: OutlineDetailRecord,
  maxChars = 12_000,
): string {
  return clip(JSON.stringify({
    id: outline.id,
    level: outline.level,
    version: outline.version,
    status: outline.status,
    payload: outline.payload,
    chapters: outline.chapters.map((chapter) => ({
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      events: chapter.events,
      characters: chapter.characters,
      infoGain: chapter.infoGain,
      hook: chapter.hook,
      function: chapter.function,
      wordTarget: chapter.wordTarget,
    })),
  }), maxChars);
}

export function buildParentOutlineText(
  parent: OutlineDetailRecord | null,
  maxChars = OUTLINE_PARENT_MAX_CHARS,
): string {
  if (parent === null) return '（无）';
  const chapters = parent.chapters.slice(0, 20).map((chapter) => ({
    chapterNo: chapter.chapterNo,
    title: chapter.title,
    events: chapter.events,
    infoGain: chapter.infoGain,
    hook: chapter.hook,
    function: chapter.function,
    wordTarget: chapter.wordTarget,
  }));
  return clip(
    JSON.stringify({
      level: parent.level,
      version: parent.version,
      payload: parent.payload,
      chapters,
    }),
    maxChars,
  );
}

/** L2 的候选章数：优先按 L1 的卷界求和，缺数据时给 20 章，封顶 30。 */
export function resolveCandidateChapterCount(
  level: OutlineLevel,
  parent: OutlineDetailRecord | null,
): number {
  if (level !== 'L2') return 0;
  const volumes = parent?.payload?.['volumes'];
  if (Array.isArray(volumes)) {
    let total = 0;
    for (const item of volumes) {
      if (typeof item !== 'object' || item === null) continue;
      const volume = item as Record<string, unknown>;
      const from = Number(volume['chapterFrom']);
      const to = Number(volume['chapterTo']);
      if (Number.isInteger(from) && Number.isInteger(to) && to >= from) {
        total += to - from + 1;
        continue;
      }
      const count = Number(volume['targetChapters'] ?? volume['chapterCount']);
      if (Number.isInteger(count) && count > 0) total += count;
    }
    // 不在这里截断：全书章纲按批生成（`outline-l2.ts`），截成 30 章会让后面的章节没计划
    if (total > 0) return Math.min(Math.max(total, 5), OUTLINE_L2_TOTAL_MAX);
  }
  return OUTLINE_L2_CHAPTERS_DEFAULT;
}

// ── 全书规模与「本批不是结局」（2026-11-06）────────────────────────────
/** L1 volumes 里排到的最大章号（0 = 没写章界）。 */
function maxVolumeChapterTo(payload: Record<string, unknown> | null | undefined): number {
  const volumes = payload?.['volumes'];
  if (!Array.isArray(volumes)) return 0;
  let maxTo = 0;
  for (const item of volumes) {
    if (typeof item !== 'object' || item === null) continue;
    const to = Number((item as Record<string, unknown>)['chapterTo']);
    if (Number.isInteger(to) && to > maxTo) maxTo = to;
  }
  return maxTo;
}

/**
 * 全书规划章数：优先看 L1 卷界（作者已确认的计划），否则按目标字数 / 单章 4000 字估算。
 *
 * 为什么必须算出来：L2 生成时若只告诉模型「输出 N 章」，它会把这一批当成全书——
 * 实测 80 万字、目标 200 章的书，给了 10 章详细纲，第 10 章就写「大结局」，
 * 后面的 190 章无处落脚，字数目标直接落空。
 */
export function resolvePlannedChapterTotal(input: {
  readonly parent: OutlineDetailRecord | null;
  readonly lengthTarget: number | null;
}): number | null {
  const fromVolumes = maxVolumeChapterTo(input.parent?.payload ?? null);
  if (fromVolumes > 0) return fromVolumes;
  if (input.lengthTarget !== null && input.lengthTarget > 0) {
    return Math.max(1, Math.round(input.lengthTarget / CHAPTER_WORD_TARGET));
  }
  return null;
}

/**
 * 范围硬约束块：告诉模型「本批是全书哪一段」。
 *
 * 追加在 system 末尾（模板可覆盖、这个块不可覆盖）：模板来自库、可能被作者改过，
 * 而「不要把第 10 章写成大结局」是数据一致性要求，不能依赖模板版本。
 */
export function buildOutlineRangeBlock(input: {
  readonly level: OutlineLevel;
  readonly startNo: number;
  readonly count: number;
  readonly totalChapters: number | null;
  readonly lengthTarget: number | null;
  /** 本批落在 L1 的哪一卷（有卷界才能卡节奏：别用 10 章把一卷冲完）。 */
  readonly volume?: {
    readonly no: number;
    readonly title: string;
    readonly chapterFrom: number;
    readonly chapterTo: number;
    readonly coreEvent: string;
    readonly goal: string;
  } | null;
  /** 本批跨进了下一卷时给下一卷（从它的 chapterFrom 起才允许写该卷事件）。 */
  readonly crossesInto?: {
    readonly no: number;
    readonly title: string;
    readonly chapterFrom: number;
  } | null;
}): string {
  if (input.level === 'L0') return '';
  const totalText = input.totalChapters === null ? '未知' : String(input.totalChapters);
  const words =
    input.lengthTarget === null
      ? ''
      : `（全书约 ${String(Math.max(1, Math.round(input.lengthTarget / 10_000)))} 万字）`;
  if (input.level === 'L1') {
    if (input.totalChapters === null) return '';
    return [
      '',
      '## 全书规模（硬约束）',
      `- 全书目标 ${words === '' ? '字数未知' : words}，按单章 ${String(CHAPTER_WORD_TARGET)} 字计算约 ${totalText} 章。`,
      `- volumes 的 chapterFrom/chapterTo 必须连成一条从第 1 章到约第 ${totalText} 章的时间线，不要把全书写成十来章。`,
      '- 每卷的章数区间要能承接上一卷；卷界必须首尾相接，不留空洞、不互相重叠。',
    ].join('\n');
  }
  const endNo = input.startNo + input.count - 1;
  const lines = [
    '',
    '## 本批章纲的边界（硬约束）',
    `- 本批是全书第 ${String(input.startNo)}–${String(endNo)} 章（共 ${String(input.count)} 章），**只是全书的一段**；全书规划约 ${totalText} 章${words}。`,
    '- 本批结束时主线矛盾必须仍未解决：禁止在最后一章安排「大结局 / 全书完 / 终章 / 尾声 / 尘埃落定 / 最终决战胜利」式收尾，也不得让主角达成终极目标。',
    '- 每章 hook 指向「接下来还会发生什么」；最后一章的 hook 尤其要留新危机、新目标或未解疑问。',
    '- 可以在本批内解决一个局部冲突，但必须立刻引出更大的问题，保持主线持续推进。',
    '- 节奏要均匀：不要把多章的情节压进一章，也不要用无信息量的过渡章凑数；每章推进一小步。',
  ];
  const volume = input.volume ?? null;
  if (volume !== null) {
    lines.push(
      `- 本批属于第 ${String(volume.no)} 卷《${volume.title}》（第 ${String(volume.chapterFrom)}–${String(volume.chapterTo)} 章）` +
        (volume.coreEvent === '' ? '。' : `，本卷核心事件：${volume.coreEvent}。`),
      `- 节奏对齐卷纲：本批 ${String(input.count)} 章只推进该卷剧情的一部分，**本卷核心事件不得在本批内完成**（最早在第 ${String(volume.chapterTo)} 章附近收束）；不得提前使用后面卷的事件。`,
    );
    if (volume.goal !== '') {
      lines.push(`- 本卷目标（供把握推进程度）：${volume.goal}`);
    }
  }
  const next = input.crossesInto ?? null;
  if (next !== null) {
    lines.push(
      `- 本批跨入第 ${String(next.no)} 卷《${next.title}》：从第 ${String(next.chapterFrom)} 章起才可进入该卷的事件，之前仍属上一卷。`,
    );
  }
  return lines.join('\n');
}

/** 结局类措辞：出现在**最后一章的章名或 hook** 里，基本就是把这一段当全书收尾了。 */
const FINALE_MARKERS =
  /大结局|全书完|全文完|剧终|终章|尾声|尘埃落定|皆大欢喜|故事到此结束|最终胜利|画上句号/u;

/**
 * 找出「提前收尾」的痕迹（只看最后一章的章名与 hook）。
 *
 * 只看这两个字段是有意的：events 里写「这一战尘埃落定」是局部收束，不该误杀；
 * 而 hook 是本章停在哪里——它写成大结局，后面就没戏了。
 */
export function findFinaleMarker(chapters: readonly OutlineChapterInput[]): string | null {
  const last = chapters[chapters.length - 1];
  if (last === undefined) return null;
  const probes = [last.title ?? '', last.hook ?? ''].join('\n');
  const hit = FINALE_MARKERS.exec(probes);
  return hit === null ? null : hit[0];
}

// ── 续写偏移（FR-12 增强）────────────────────────────────────────────────
export const SEQUEL_RECAP_MAX_CHARS = 1_200;
export const SEQUEL_TAIL_MAX_CHARS = 400;
export const SEQUEL_THREAD_MAX_ITEMS = 12;
export const SEQUEL_THREAD_MAX_CHARS = 160;

/**
 * 续写的硬约束块：前文已经存在时，模型必须知道「从第几章起写」与「哪些坑还没填」。
 *
 * 为什么在代码里追加而不是改 `L4.outline_candidates` 模板：模板改动要走一条播种迁移
 * （版本化 + 漂移门禁），而这一块的数据是**每个作品每次都不一样**的运行时事实
 * （末章号、线索清单、原文结尾），本来就不属于静态模板。
 * 无正文的新作品返回空串，与改动前逐字一致——这是这条路径的回归底线。
 */
export interface SequelBrief {
  /** 本次输出的最小合法章号（= 已有正文的最大章号 + 1）。 */
  readonly chapterStartNo: number;
  readonly existingChapterCount: number;
  readonly sourceTitle?: string | null;
  readonly recap?: string | null;
  readonly openThreads?: readonly string[];
  readonly lastChapterTail?: string | null;
}

function clipTail(value: string, max: number): string {
  const text = value.trim();
  return text.length <= max ? text : `…${text.slice(text.length - max)}`;
}

export function buildSequelBriefBlock(brief: SequelBrief | null): string {
  if (brief === null || brief.chapterStartNo <= 1) return '';
  const start = brief.chapterStartNo;
  const lines: string[] = [
    '【续写约束（必须逐条遵守）】',
    `前 ${String(brief.existingChapterCount)} 章是已完成的正文` +
      (brief.sourceTitle === null || brief.sourceTitle === undefined || brief.sourceTitle === ''
        ? ''
        : `（来源《${brief.sourceTitle}》）`) +
      `，章号 1–${String(start - 1)} 一律不得出现在本次输出里。`,
    `章号从 ${String(start)} 开始连续递增，不得回退、不得复用已有章号、不得留空档。`,
  ];
  const recap = clip((brief.recap ?? '').trim(), SEQUEL_RECAP_MAX_CHARS);
  // 「与它冲突的内容一律算错」这句只在真有前情要点时才说：没有要点却引用【前情要点】，
  // 模型会自己去原文里编一份基准出来，那正是我们要防的失忆式续写。
  if (recap !== '') {
    lines.push(
      '已发生的事实（人物关系、已死人物、已揭底牌）以【前情要点】为准：与它冲突的内容一律算错，不要为了反转推翻原文。',
      `【前情要点】\n${recap}`,
    );
  }
  const threads = (brief.openThreads ?? [])
    .map((item) => clip(item.trim(), SEQUEL_THREAD_MAX_CHARS))
    .filter((item) => item !== '')
    .slice(0, SEQUEL_THREAD_MAX_ITEMS);
  if (threads.length > 0) {
    lines.push(
      `【原文留下、尚未回收的线索】\n${threads.map((item) => `- ${item}`).join('\n')}\n` +
        '这些线索必须在续作里推进或回收；确实不打算处理的，写进 warnings 说明为什么。',
    );
  }
  const tail = clipTail((brief.lastChapterTail ?? '').trim(), SEQUEL_TAIL_MAX_CHARS);
  if (tail !== '') {
    lines.push(`【原文最后一段（文风、时态、人称与语气的唯一基准）】\n${tail}`);
  }
  return `\n\n${lines.join('\n')}`;
}

/**
 * 章号下限校验（续写场景）。
 *
 * 为什么必须在校验层拦而不能靠 `materializeChaptersFromOutline`：那里是
 * `has_chapter` 比对 + `ON CONFLICT DO NOTHING`——模型给出 1..30 而原文已占 1..46 时，
 * 任务照样绿、章节一条不建，作者看到的是「生成成功但没有新章」。
 */
function offendingChapterNos(chapters: readonly OutlineChapterInput[], min: number): number[] {
  return chapters.filter((chapter) => chapter.chapterNo < min).map((chapter) => chapter.chapterNo);
}

function offendingVolumeStarts(payload: Record<string, unknown> | null, min: number): number[] {
  const volumes = payload?.['volumes'];
  if (!Array.isArray(volumes)) return [];
  const bad: number[] = [];
  for (const item of volumes) {
    if (typeof item !== 'object' || item === null) continue;
    const from = Number((item as Record<string, unknown>)['chapterFrom']);
    if (Number.isFinite(from) && from < min) bad.push(Math.trunc(from));
  }
  return bad;
}

function positiveInt(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 模型输出的 chapters → 与 createOutline 同形状；缺合法 chapterNo 的条目直接丢掉。 */
export function normalizeOutlineChapters(raw: unknown): OutlineChapterInput[] {
  if (!Array.isArray(raw)) return [];
  const out: OutlineChapterInput[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as Record<string, unknown>;
    const chapterNo = positiveInt(row['chapterNo']);
    if (chapterNo === null) continue;
    out.push({
      chapterNo,
      ...(typeof row['title'] === 'string' ? { title: row['title'] } : {}),
      ...(row['events'] === undefined ? {} : { events: row['events'] }),
      ...(row['characters'] === undefined ? {} : { characters: row['characters'] }),
      ...(typeof row['infoGain'] === 'string' ? { infoGain: row['infoGain'] } : {}),
      ...(typeof row['hook'] === 'string' ? { hook: row['hook'] } : {}),
      ...(typeof row['function'] === 'string' ? { function: row['function'] } : {}),
      // 字数一律按项目口径落库：模型写 250 也得回到 4000，否则大纲页与正文生成各拿各的数。
      wordTarget: normalizeChapterWordTarget(row['wordTarget']),
    });
  }
  return out.sort((left, right) => left.chapterNo - right.chapterNo);
}

/** 解析时可选的「上游交代」：用来把截断与语法错误区分开。 */
export interface ParseOutlineMeta {
  /** 网关给的 `finish_reason`；`length` = 撞到 max_tokens 被截断。 */
  readonly finishReason?: string | null;
  readonly maxTokens?: number;
}

/** 模型输出 → JSON；支持 Markdown 围栏与前后废话，但核心必须是对象。 */
export function parseOutlineCandidateOutput(
  text: string,
  meta: ParseOutlineMeta = {},
): {
  readonly payload: Record<string, unknown> | null;
  readonly chapters: readonly OutlineChapterInput[];
  readonly warnings: readonly string[];
} {
  const { parsed, repaired } = tryParseCandidate(text, meta);
  const row = parsed as Record<string, unknown>;
  const payload =
    typeof row['payload'] === 'object' && row['payload'] !== null && !Array.isArray(row['payload'])
      ? (row['payload'] as Record<string, unknown>)
      : null;
  const modelWarnings = Array.isArray(row['warnings'])
    ? row['warnings'].filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
  const warnings = repaired
    ? [
        '模型输出被 max_tokens 截断：已自动保留完整的部分，截断处之后的内容丢失。建议重试或减小候选规模以获取完整结果。',
        ...modelWarnings,
      ]
    : modelWarnings;
  return { payload, chapters: normalizeOutlineChapters(row['chapters']), warnings };
}

function toParseError(detail: string, meta: ParseOutlineMeta): Error {
  // 截断与语法错误的报错长得一模一样（都可能是 `Expected ',' or ']' after array element`），
  // 只看 JSON.parse 会把「预算不够」误诊成「模型不会写 JSON」。finish_reason 是唯一可靠判据。
  if (meta.finishReason === 'length') {
    return new Error(
      `候选输出被截断：max_tokens=${String(meta.maxTokens ?? '?')} 已用尽（finish_reason=length），` +
        `JSON 在末尾不完整。可以重试、把候选数调小，或换上下文更长的模型（原始报错：${detail}）`,
    );
  }
  return new Error(`模型输出不是合法 JSON：${detail}`);
}

/**
 * 截断自救（2026-11-09，作者 90 万字实测：L0 候选 max_tokens=3200 不够，角色表
 * 写到一半撞预算，整单失败白白烧掉已生成的内容）。
 *
 * 从末尾往前找「括号平衡且能成功 parse」的截断点：截断发生在 chapters 数组或
 * mainCharacters 数组中间时，丢掉最后半个条目、保留前面所有完整内容——
 * 部分成果远好于整单失败（调用方会看到截断 warning 并可重试补全）。
 * 最多回试 40 个候选点，足够回退到上一个完整对象；全部失败返回 null。
 */
export function repairTruncatedJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  const body = text.slice(start);
  const cutPoints: number[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth >= 1) cutPoints.push(i);
    }
  }
  for (let i = cutPoints.length - 1; i >= Math.max(0, cutPoints.length - 40); i -= 1) {
    const cut = cutPoints[i];
    // noUncheckedIndexedAccess：下标在循环界内仍被视为可能 undefined，显式挡一下
    if (cut === undefined) continue;
    const prefix = body.slice(0, cut + 1);
    const stack: string[] = [];
    let str = false;
    let esc = false;
    for (let j = 0; j < prefix.length; j += 1) {
      const ch = prefix[j];
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') {
        str = !str;
        continue;
      }
      if (str) continue;
      if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') stack.pop();
    }
    if (str) continue;
    const closers = stack
      .slice()
      .reverse()
      .map((open) => (open === '{' ? '}' : ']'))
      .join('');
    try {
      const parsed: unknown = JSON.parse(prefix + closers);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 该截断点悬空（如截在「"key":」后），往前试下一个
    }
  }
  return null;
}

function tryParseCandidate(
  text: string,
  meta: ParseOutlineMeta,
): { parsed: Record<string, unknown>; repaired: boolean } {
  // P1-3：先用统一抽取（括号配对 + 尾逗号修复）；只有「被 max_tokens 截断」时
  // 才进入本模块特有的截断自救（保留已生成的完整部分，丢最后半个条目）。
  try {
    const parsed = parseJsonPayload(text, {
      expect: 'object',
      finishReason: meta.finishReason,
    });
    return { parsed: parsed as Record<string, unknown>, repaired: false };
  } catch (error) {
    const code = error instanceof JsonPayloadError ? error.code : null;
    if (meta.finishReason === 'length') {
      const body = stripJsonFence(text);
      const start = body.indexOf('{');
      if (start >= 0) {
        const repaired = repairTruncatedJson(body.slice(start));
        if (repaired !== null) return { parsed: repaired, repaired: true };
      }
      throw toParseError('JSON 在第一个闭合括号之前就被截断', meta);
    }
    if (code === 'E_JSON_MISSING' || code === 'E_JSON_SHAPE') {
      throw new Error('模型输出不是 JSON 对象');
    }
    throw toParseError(error instanceof Error ? error.message : String(error), meta);
  }
}

function missingL0Fields(payload: Record<string, unknown> | null): string[] {
  if (payload === null) return [...L0_REQUIRED_FIELDS];
  return L0_REQUIRED_FIELDS.filter((key) => {
    const value = payload[key];
    if (value === undefined || value === null) return true;
    if (typeof value === 'string') return value.trim() === '';
    if (Array.isArray(value)) return value.length === 0;
    return false;
  });
}

/** 中日韩统一表意文字（含扩展 A）：本项目只做中文写作，大纲文字必须落在这里。 */
const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff]/u;

/** 把候选里「给人读的文字」拼起来（跳过 chapterNo/wordTarget 这类数字字段）。 */
function humanReadableText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => humanReadableText(item)).join(' ');
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== 'chapterNo' && key !== 'wordTarget')
      .map(([, item]) => humanReadableText(item))
      .join(' ');
  }
  return '';
}

/**
 * 英文候选的确定性闸门（提示词只能提高服从率，不能保证）。
 * 判定只看事实：可读文字够长（≥20 字）却一个汉字都没有 → 判无效。
 * 中英混排（人名/术语用拉丁）不误杀，因为只要出现汉字就通过。
 */
export function isEnglishOnlyOutlineOutput(payload: Record<string, unknown> | null, chapters: readonly unknown[]): boolean {
  const text = `${humanReadableText(payload)} ${humanReadableText(chapters)}`;
  if (text.replace(/\s+/gu, '').length < 20) return false;
  return !CJK_PATTERN.test(text);
}

/** 返回 null = 候选可用；否则是给任务日志/用户看的失败原因。 */
export function validateOutlineCandidate(
  level: OutlineLevel,
  payload: Record<string, unknown> | null,
  chapters: readonly OutlineChapterInput[],
  options: {
    readonly minL2Chapters?: number;
    readonly minChapterNo?: number;
    /** L2：本批不是全书时禁止把最后一章写成结局（提前收尾会让字数目标落空）。 */
    readonly forbidFinale?: boolean;
    /** L2 分批：本批章号上界，越界说明模型在提前写后面批次的内容。 */
    readonly maxChapterNo?: number;
    /** L1：全书目标字数，用来卡「80 万字的书写成 10 章」这种规模不足。 */
    readonly lengthTarget?: number | null;
  } = {},
): string | null {
  if (isEnglishOnlyOutlineOutput(payload, chapters)) {
    return '候选是英文输出（本项目只做中文写作），已判无效；可重试，或把创作提示词写成中文';
  }
  const minChapterNo = options.minChapterNo ?? 1;
  if (level === 'L0') {
    const missing = missingL0Fields(payload);
    return missing.length === 0 ? null : `L0 缺少字段：${missing.join(', ')}`;
  }
  if (level === 'L1') {
    const volumes = payload?.['volumes'];
    if (!Array.isArray(volumes) || volumes.length === 0) return 'L1 缺少非空 volumes 数组';
    if (minChapterNo > 1) {
      const bad = offendingVolumeStarts(payload, minChapterNo);
      if (bad.length > 0) {
        return `续写大纲的卷起始章号必须 ≥ ${String(minChapterNo)}（前 ${String(minChapterNo - 1)} 章已完成正文），本次出现 ${bad.join('、')}`;
      }
    }
    // 规模闸门：80 万字的书写成 10 章，后面 L2 再怎么写都补不回来（用户实踩：
    // 第 10 章就写了结局）。按单章 4000 字折算，计划章数不足目标的 60% 判为「卷章规模不足」。
    const target = options.lengthTarget ?? null;
    if (target !== null && target > 0) {
      const planned = maxVolumeChapterTo(payload);
      const expected = Math.max(1, Math.round(target / CHAPTER_WORD_TARGET));
      if (planned > 0 && planned < expected * 0.6) {
        return `L1 卷章规模不足：volumes 只排到第 ${String(planned)} 章（约 ${String(Math.round((planned * CHAPTER_WORD_TARGET) / 10_000))} 万字），全书目标是约 ${String(expected)} 章（${String(Math.round(target / 10_000))} 万字）；请把每卷的 chapterFrom/chapterTo 展开到能承接全书篇幅`;
      }
    }
    return null;
  }
  if (chapters.length === 0) return 'L2 没有可用章节';
  const seen = new Set<number>();
  for (const chapter of chapters) {
    if (seen.has(chapter.chapterNo)) return `L2 章号重复：${String(chapter.chapterNo)}`;
    seen.add(chapter.chapterNo);
  }
  if (minChapterNo > 1) {
    const bad = offendingChapterNos(chapters, minChapterNo);
    if (bad.length > 0) {
      return `续写章纲的章号必须 ≥ ${String(minChapterNo)}（前 ${String(minChapterNo - 1)} 章是已完成正文），本次出现 ${bad.slice(0, 8).join('、')}${bad.length > 8 ? ' 等' : ''}`;
    }
  }
  const minChapters = options.minL2Chapters ?? 3;
  if (chapters.length < minChapters) {
    return `L2 只生成 ${String(chapters.length)} 章，少于 ${String(minChapters)} 章`;
  }
  // 把「本批」当「全书」收尾：这是字数目标落空的最直接原因（实踩：10 章纲第 10 章写大结局）
  if (options.forbidFinale === true) {
    const marker = findFinaleMarker(chapters);
    if (marker !== null) {
      return `L2 最后一章把本批当成了全书结尾（章名或 hook 出现「${marker}」）：本批只是全书的一段，必须留下未解决的主线冲突与下一步钩子`;
    }
  }
  // 越界：分批生成时模型爱顺手把下一批也写了，导致章号重叠、节奏前移
  const maxChapterNo = options.maxChapterNo;
  if (maxChapterNo !== undefined) {
    const over = chapters.filter((chapter) => chapter.chapterNo > maxChapterNo);
    if (over.length > 0) {
      return `本批章纲只到第 ${String(maxChapterNo)} 章，出现了第 ${String(over[0]?.chapterNo ?? 0)} 章等 ${String(over.length)} 章越界内容；后面批次会写它们`;
    }
  }
  return null;
}

/**
 * 候选输出预算：按层级给，且不超过模型窗口的 45%。
 *
 * 2026-11-03 实踩：L0 原本只有 1800，本机 35B 在写第二、三个候选时撞上上限被截断
 * （报错是 `Expected ',' or ']' after array element`，看着像语法错，实际是预算不够）。
 * L0 十段 + 角色表 + 世界观描述很容易过 2k tokens，这里按实测放宽。
 */
export function candidateMaxTokens(level: OutlineLevel, contextWindow: number): number {
  const base = level === 'L0' ? 8_000 : level === 'L1' ? 12_000 : 16_000;
  const cap = Math.max(600, Math.floor(contextWindow * 0.45));
  return Math.min(base, cap);
}
// ── C5：候选多样性闸门 ──────────────────────────────────────────────

/** 两案结构相似度超过该值就提示换角度重跑（与 D7 口径一致）。 */
export const CANDIDATE_SIMILARITY_GATE = 0.6;

export interface CandidateDiversityReport {
  readonly pairs: readonly { readonly a: string; readonly b: string; readonly similarity: number }[];
  readonly max: number;
  readonly warnings: readonly string[];
}

/** 章表 `characters` 字段是 unknown：既可能是 string[]，也可能是 [{name}]。两种都收。 */
function candidateCharacters(candidate: OutlineCandidate): string[] {
  const names = new Set<string>();
  for (const chapter of candidate.chapters) {
    const raw: unknown = chapter.characters;
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (typeof item === 'string' && item.trim() !== '') {
        names.add(item.trim());
        continue;
      }
      if (typeof item === 'object' && item !== null) {
        const name = (item as Record<string, unknown>)['name'];
        if (typeof name === 'string' && name.trim() !== '') names.add(name.trim());
      }
    }
  }
  return [...names];
}

/** 事件文本抽实词（复用 C4 的 keyTerms）：句子级 Jaccard 太严（永远 0），实词集合才比得出「讲了同一个故事」。 */
function candidateEventTerms(candidate: OutlineCandidate): string[] {
  const text = candidate.chapters
    .map((chapter) =>
      Array.isArray(chapter.events)
        ? chapter.events.filter((event): event is string => typeof event === 'string').join(' ')
        : '',
    )
    .join(' ');
  return [...new Set(keyTerms(text))];
}

/**
 * 候选两两相似度（C5，依赖 D7 的 candidateSimilarity）。
 *
 * 只比较 characters + events：候选章表没有结构化的「地点」字段，
 * 空集对空集恒为 0，放进均值只会把真相似压到阈值以下（虚报「够多样」）。
 *
 * L0/L1 候选没有章表（chapters=[]），两个集合都为空 → 相似度 0 → 不出警告。
 * 这是刻意的：没有数据就不下判断，不假装「这批候选很不一样」。
 */
export function outlineCandidateDiversity(candidates: readonly OutlineCandidate[]): CandidateDiversityReport {
  if (candidates.length < 2) return { pairs: [], max: 0, warnings: [] };
  const report = candidateSimilarity(
    candidates.map((candidate) => ({
      label: `#${String(candidate.ordinal)} ${candidate.angle}`,
      characters: candidateCharacters(candidate),
      places: [],
      events: candidateEventTerms(candidate),
    })),
    { fields: ['characters', 'events'] },
  );
  const warnings = report.pairs
    .filter((pair) => pair.similarity > CANDIDATE_SIMILARITY_GATE)
    .map(
      (pair) =>
        `候选 ${pair.a} 与 ${pair.b} 的结构相似度 ${(pair.similarity * 100).toFixed(0)}%，可能讲了同一个故事——建议换角度重跑再选。`,
    );
  return { pairs: report.pairs, max: report.max, warnings };
}
