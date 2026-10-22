/**
 * QA-04 盲评抽样准备（纯函数）：固定 seed 抽样、打乱、生成工作表/答案键/复判表。
 *
 * 铁律：
 * - 抽样与打乱只用 `mulberry32(seed)`，同输入 + 同 seed 必须得到同一份工作表；
 * - 工作表与答案键分离，评审时只给工作表与 `qa04-segments/`；
 * - 不伪造段数：输入不足时全部使用并在 `warnings` 里写明，最终指标会因 n<50 只能 observe。
 */
'use strict';

import { mulberry32 } from './stats';

export type SegmentSource = 'ai' | 'human';

export interface RawSegment {
  readonly source: SegmentSource;
  readonly name: string;
  readonly text: string;
}

export interface PreparedSegment {
  readonly id: string;
  readonly source: SegmentSource;
  readonly originalName: string;
  readonly text: string;
  readonly chars: number;
}

export interface PrepareQa04Options {
  readonly seed?: number;
  readonly aiCount?: number;
  readonly humanCount?: number;
  readonly retestCount?: number;
}

export interface PreparedQa04 {
  readonly segments: readonly PreparedSegment[];
  readonly worksheetCsv: string;
  readonly answerKeyJson: string;
  readonly retestCsv: string;
  readonly warnings: readonly string[];
}

const DEFAULT_SEED_QA04 = 20261022;

/** 去空白后的字符数（含标点）；只用于确认「同字数区间」。 */
export function countChars(text: string): number {
  return Array.from(text.replace(/\s/gu, '')).length;
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const current = copy[index] as T;
    copy[index] = copy[swap] as T;
    copy[swap] = current;
  }
  return copy;
}

function hashText(text: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16);
}

function sortByName(segments: readonly RawSegment[]): RawSegment[] {
  return [...segments].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

export function prepareQa04(inputs: readonly RawSegment[], options: PrepareQa04Options = {}): PreparedQa04 {
  const seed = options.seed ?? DEFAULT_SEED_QA04;
  const aiCount = options.aiCount ?? 50;
  const humanCount = options.humanCount ?? 50;
  const retestCount = options.retestCount ?? 30;
  if (!Number.isInteger(seed)) throw new Error(`seed 必须是整数：${String(seed)}`);
  for (const [name, value] of [
    ['aiCount', aiCount],
    ['humanCount', humanCount],
    ['retestCount', retestCount],
  ] as const) {
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 必须是正整数：${String(value)}`);
  }

  const normalized = inputs.map((input) => {
    if (input.source !== 'ai' && input.source !== 'human') {
      throw new Error(`未知来源：${String(input.source)}（只接受 ai/human）`);
    }
    if (input.name.trim() === '') throw new Error('段文件名不能为空');
    const text = input.text.replace(/\r\n/gu, '\n').trim();
    if (text === '') throw new Error(`段 ${input.name} 内容为空`);
    return { source: input.source, name: input.name.trim(), text };
  });

  const warnings: string[] = [];
  const aiPool = sortByName(normalized.filter((item) => item.source === 'ai'));
  const humanPool = sortByName(normalized.filter((item) => item.source === 'human'));
  if (aiPool.length === 0 || humanPool.length === 0) {
    throw new Error(
      `AI 段与本人段都必须至少 1 段（当前 AI=${String(aiPool.length)}、本人=${String(humanPool.length)}）`,
    );
  }
  if (aiPool.length < aiCount) warnings.push(`AI 段不足：需要 ${String(aiCount)}，实际 ${String(aiPool.length)}`);
  if (humanPool.length < humanCount) {
    warnings.push(`本人段不足：需要 ${String(humanCount)}，实际 ${String(humanPool.length)}`);
  }

  const duplicates = new Map<string, string[]>();
  for (const item of normalized) {
    const key = hashText(item.text);
    duplicates.set(key, [...(duplicates.get(key) ?? []), item.name]);
  }
  for (const names of duplicates.values()) {
    if (names.length > 1) warnings.push(`重复文本：${names.join('、')}`);
  }

  const random = mulberry32(seed);
  const aiSample = shuffle(aiPool, random).slice(0, Math.min(aiCount, aiPool.length));
  const humanSample = shuffle(humanPool, random).slice(0, Math.min(humanCount, humanPool.length));
  const combined = shuffle([...aiSample, ...humanSample], random);

  const segments: PreparedSegment[] = combined.map((item, index) => ({
    id: `S${String(index + 1).padStart(3, '0')}`,
    source: item.source,
    originalName: item.name,
    text: item.text,
    chars: countChars(item.text),
  }));

  const outOfRange = segments.filter((segment) => segment.chars < 2_000 || segment.chars > 3_000);
  if (outOfRange.length > 0) {
    const sample = outOfRange
      .slice(0, 5)
      .map((segment) => `${segment.id}(${String(segment.chars)} 字符)`)
      .join('、');
    warnings.push(
      `字数区间偏离 2000–3000：${sample}${outOfRange.length > 5 ? ` 等 ${String(outOfRange.length)} 段` : ''}`,
    );
  }

  const worksheetCsv = [
    'segment_id,chars,verdict,notes',
    ...segments.map((segment) => `${segment.id},${String(segment.chars)},,`),
    '',
  ].join('\n');

  const answerKeyJson = `${JSON.stringify(
    {
      seed,
      segments: segments.map((segment) => ({
        id: segment.id,
        source: segment.source,
        originalName: segment.originalName,
      })),
    },
    null,
    2,
  )}\n`;

  const retestRandom = mulberry32((seed + 1) >>> 0);
  const retestIds = shuffle(
    segments.map((segment) => segment.id),
    retestRandom,
  )
    .slice(0, Math.min(retestCount, segments.length))
    .sort();
  if (segments.length < retestCount) {
    warnings.push(`复判样本不足：需要 ${String(retestCount)}，实际 ${String(segments.length)}`);
  }
  const retestCsv = ['segment_id,round2', ...retestIds.map((id) => `${id},`), ''].join('\n');

  return { segments, worksheetCsv, answerKeyJson, retestCsv, warnings };
}

export { DEFAULT_SEED_QA04 };
