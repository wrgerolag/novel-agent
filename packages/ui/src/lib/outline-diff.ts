import type {
  OutlineCandidateChapterView,
  OutlineCandidateView,
  OutlineDetailView,
} from '../api/client';

export interface OutlineFieldDiff {
  readonly key: string;
  readonly label: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly changed: boolean;
}

export interface OutlineVolumeDiff {
  readonly no: number;
  readonly title: string;
  readonly status: 'added' | 'removed' | 'changed' | 'unchanged';
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown> | null;
}

export interface OutlineChapterDiff {
  readonly chapterNo: number;
  readonly title: string;
  readonly status: 'added' | 'removed' | 'changed' | 'unchanged';
  readonly before: OutlineCandidateChapterView | null;
  readonly after: OutlineCandidateChapterView | null;
  readonly changedFields: readonly string[];
}

export interface OutlineDiff {
  readonly fields: readonly OutlineFieldDiff[];
  readonly volumes: readonly OutlineVolumeDiff[];
  readonly chapters: readonly OutlineChapterDiff[];
  readonly changedCount: number;
}

const L0_LABELS: Readonly<Record<string, string>> = {
  genre: '题材',
  theme: '主题',
  centralConflict: '核心冲突',
  ending: '结局',
  pov: '叙事视角',
  pacing: '节奏',
  lengthTarget: '目标篇幅',
  mainCharacters: '主要人物',
  worldHook: '世界观钩子',
  sellingPoint: '卖点',
};

const CHAPTER_FIELD_LABELS: Readonly<Record<string, string>> = {
  title: '标题',
  events: '事件',
  characters: '人物',
  infoGain: '信息增量',
  hook: '章末钩',
  function: '章功能',
  wordTarget: '目标字数',
};

function stable(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function same(before: unknown, after: unknown): boolean {
  return stable(before) === stable(after);
}

function payloadKeys(before: Record<string, unknown> | null, after: Record<string, unknown> | null): string[] {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
}

function fieldsOf(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  skip: readonly string[] = [],
): OutlineFieldDiff[] {
  return payloadKeys(before, after)
    .filter((key) => !skip.includes(key))
    .map((key) => ({
      key,
      label: L0_LABELS[key] ?? key,
      before: before?.[key],
      after: after?.[key],
      changed: !same(before?.[key], after?.[key]),
    }));
}

function volumeNo(value: Record<string, unknown>, fallback: number): number {
  const parsed = Number(value['no'] ?? value['volumeNo']);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function volumesOf(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): OutlineVolumeDiff[] {
  const beforeList = Array.isArray(before?.['volumes'])
    ? (before?.['volumes'] as readonly Record<string, unknown>[])
    : [];
  const afterList = Array.isArray(after?.['volumes'])
    ? (after?.['volumes'] as readonly Record<string, unknown>[])
    : [];
  const beforeMap = new Map<number, Record<string, unknown>>();
  const afterMap = new Map<number, Record<string, unknown>>();
  beforeList.forEach((item, index) => beforeMap.set(volumeNo(item, index + 1), item));
  afterList.forEach((item, index) => afterMap.set(volumeNo(item, index + 1), item));
  return [...new Set([...beforeMap.keys(), ...afterMap.keys()])]
    .sort((left, right) => left - right)
    .map((no) => {
      const old = beforeMap.get(no) ?? null;
      const next = afterMap.get(no) ?? null;
      const status =
        old === null ? 'added' : next === null ? 'removed' : same(old, next) ? 'unchanged' : 'changed';
      const title =
        (typeof next?.['title'] === 'string' && next['title']) ||
        (typeof old?.['title'] === 'string' && old['title']) ||
        `第 ${String(no)} 卷`;
      return { no, title, status, before: old, after: next } satisfies OutlineVolumeDiff;
    });
}

function chapterFieldChanges(
  before: OutlineCandidateChapterView | null,
  after: OutlineCandidateChapterView | null,
): string[] {
  if (before === null || after === null) return [];
  const fields: readonly (keyof OutlineCandidateChapterView)[] = [
    'title',
    'events',
    'characters',
    'infoGain',
    'hook',
    'function',
    'wordTarget',
  ];
  return fields
    .filter((field) => !same(before[field], after[field]))
    .map((field) => CHAPTER_FIELD_LABELS[field] ?? field);
}

function chaptersOf(
  before: readonly OutlineCandidateChapterView[],
  after: readonly OutlineCandidateChapterView[],
): OutlineChapterDiff[] {
  const beforeMap = new Map(before.map((chapter) => [chapter.chapterNo, chapter]));
  const afterMap = new Map(after.map((chapter) => [chapter.chapterNo, chapter]));
  return [...new Set([...beforeMap.keys(), ...afterMap.keys()])]
    .sort((left, right) => left - right)
    .map((chapterNo) => {
      const old = beforeMap.get(chapterNo) ?? null;
      const next = afterMap.get(chapterNo) ?? null;
      const status =
        old === null ? 'added' : next === null ? 'removed' : same(old, next) ? 'unchanged' : 'changed';
      return {
        chapterNo,
        title: next?.title ?? old?.title ?? '—',
        status,
        before: old,
        after: next,
        changedFields: chapterFieldChanges(old, next),
      } satisfies OutlineChapterDiff;
    });
}

/** 结构化比较：L0 看十字段，L1 看卷，L2 看章；候选里的额外 payload 字段也会列出。 */
export function diffOutline(base: OutlineDetailView, revised: OutlineCandidateView): OutlineDiff {
  const fields = fieldsOf(base.payload, revised.payload, ['volumes']);
  const volumes = volumesOf(base.payload, revised.payload);
  const chapters = chaptersOf(
    base.chapters.map((chapter) => ({
      chapterNo: chapter.chapterNo,
      title: chapter.title,
      events: chapter.events,
      characters: (chapter as { characters?: unknown }).characters,
      infoGain: chapter.infoGain ?? null,
      hook: chapter.hook ?? null,
      function: chapter.function ?? null,
      wordTarget: chapter.wordTarget ?? null,
    })),
    revised.chapters,
  );
  const changedCount =
    fields.filter((field) => field.changed).length +
    volumes.filter((volume) => volume.status !== 'unchanged').length +
    chapters.filter((chapter) => chapter.status !== 'unchanged').length;
  return { fields, volumes, chapters, changedCount };
}
