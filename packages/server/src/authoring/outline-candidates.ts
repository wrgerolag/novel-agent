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

import type { OutlineChapterInput, OutlineDetailRecord } from '@novel/storage';

export const OUTLINE_CANDIDATE_COUNT_MIN = 2;
export const OUTLINE_CANDIDATE_COUNT_MAX = 5;
export const OUTLINE_PROMPT_MAX_CHARS = 4_000;
export const OUTLINE_REFERENCE_DIGEST_MAX_CHARS = 2_400;
export const OUTLINE_REFERENCE_EXCERPTS_MAX_CHARS = 1_800;
export const OUTLINE_PARENT_MAX_CHARS = 2_000;
export const OUTLINE_L2_CHAPTERS_DEFAULT = 20;
export const OUTLINE_L2_CHAPTERS_MAX = 30;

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
    directive: '主线清晰、节奏稳、伏笔可回收，优先可读性与连载稳定性。',
  },
  {
    key: 'conflict',
    label: '冲突前置',
    directive: '尽早引爆核心冲突，提高章末钩强度，但人物选择必须符合其处境与缺陷。',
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
    directive: '用信息差、误导与章末钩推进；所有反转必须提前埋线，结局可回收。',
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
    if (total > 0) return Math.min(Math.max(total, 5), OUTLINE_L2_CHAPTERS_MAX);
  }
  return OUTLINE_L2_CHAPTERS_DEFAULT;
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
      ...(typeof row['wordTarget'] === 'number' ? { wordTarget: row['wordTarget'] } : {}),
    });
  }
  return out.sort((left, right) => left.chapterNo - right.chapterNo);
}

/** 模型输出 → JSON；支持 Markdown 围栏与前后废话，但核心必须是对象。 */
export function parseOutlineCandidateOutput(text: string): {
  readonly payload: Record<string, unknown> | null;
  readonly chapters: readonly OutlineChapterInput[];
  readonly warnings: readonly string[];
} {
  let candidate = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(candidate);
  if (fenced?.[1] !== undefined) candidate = fenced[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型输出不是 JSON 对象');
  const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('模型输出不是 JSON 对象');
  }
  const row = parsed as Record<string, unknown>;
  const payload =
    typeof row['payload'] === 'object' && row['payload'] !== null && !Array.isArray(row['payload'])
      ? (row['payload'] as Record<string, unknown>)
      : null;
  const warnings = Array.isArray(row['warnings'])
    ? row['warnings'].filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
  return { payload, chapters: normalizeOutlineChapters(row['chapters']), warnings };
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

/** 返回 null = 候选可用；否则是给任务日志/用户看的失败原因。 */
export function validateOutlineCandidate(
  level: OutlineLevel,
  payload: Record<string, unknown> | null,
  chapters: readonly OutlineChapterInput[],
  options: { readonly minL2Chapters?: number } = {},
): string | null {
  if (level === 'L0') {
    const missing = missingL0Fields(payload);
    return missing.length === 0 ? null : `L0 缺少字段：${missing.join(', ')}`;
  }
  if (level === 'L1') {
    const volumes = payload?.['volumes'];
    if (!Array.isArray(volumes) || volumes.length === 0) return 'L1 缺少非空 volumes 数组';
    return null;
  }
  if (chapters.length === 0) return 'L2 没有可用章节';
  const seen = new Set<number>();
  for (const chapter of chapters) {
    if (seen.has(chapter.chapterNo)) return `L2 章号重复：${String(chapter.chapterNo)}`;
    seen.add(chapter.chapterNo);
  }
  const minChapters = options.minL2Chapters ?? 3;
  if (chapters.length < minChapters) {
    return `L2 只生成 ${String(chapters.length)} 章，少于 ${String(minChapters)} 章`;
  }
  return null;
}

/** 候选输出预算：按层级给，且不超过模型窗口的 45%。 */
export function candidateMaxTokens(level: OutlineLevel, contextWindow: number): number {
  const base = level === 'L0' ? 1_800 : level === 'L1' ? 3_000 : 8_000;
  const cap = Math.max(600, Math.floor(contextWindow * 0.45));
  return Math.min(base, cap);
}