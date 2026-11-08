/**
 * 参考书「书籍画像」构建（0052_ref_profiles.sql / 新建向导推荐层）。
 *
 * 画像文本三段式（总量约 3000 字）：
 *   1. 书名；
 *   2. 按位置均匀抽样的章节标题（≤40 条，不只取前几章）；
 *   3. 5 段位置均匀的正文节选（开头 / 1/4 / 中 / 3/4 / 结尾，每段 ≤400 字）。
 *
 * 为什么不拿分块向量求质心：分块质心会被文风相近的书拉走；
 * 画像里显式放进书名与章节标题后，「末世」「修仙」这类题材词能直接命中标题。
 *
 * 纪律：
 * - `source_hash` = 画像文本的 sha256：同一模型下文本没变就跳过重嵌（重跑不重复烧 CPU）；
 * - 画像失败**绝不阻断**解析/推荐主流程（调用方 catch 后只降级）；
 * - 取样由存储层 SQL 完成（`getRefProfileSource`），本文件只做拼装与嵌入。
 */
'use strict';

import { createHash } from 'node:crypto';

import { embedQuery, VECTOR_COLUMN_DIM, type EmbeddingProvider } from '@novel/ai-engine';
import {
  REF_PROFILE_EXCERPT_CHARS,
  REF_PROFILE_EXCERPT_SLOTS,
  REF_PROFILE_MAX_CHARS,
  REF_PROFILE_TITLE_SLOTS,
  type RefProfileRecord,
  type RefProfileSourceRecord,
} from '@novel/storage';

/** 画像构建只需要这四个口（AuthoringStore 结构性满足；ops 脚本也用这个窄面）。 */
export interface RefProfileStore {
  getRefProfileSource(refId: string): Promise<RefProfileSourceRecord | null>;
  getRefProfile(refId: string): Promise<RefProfileRecord | null>;
  upsertRefProfile(
    refId: string,
    input: {
      readonly profileText: string;
      readonly embedding: readonly number[];
      readonly dim: number;
      readonly modelId: string | null;
      readonly sourceHash: string;
    },
  ): Promise<void>;
  listRefsNeedingProfile(
    modelId: string | null,
    limit: number,
  ): Promise<readonly { readonly id: string; readonly title: string }[]>;
}

const TITLE_LINE_MAX_CHARS = 100;
/** 章节标题行整体截断（40 条 × 平均 20 字仍可能超，硬顶防止标题挤掉正文节选）。 */
const TITLES_LINE_MAX_CHARS = 800;

/**
 * 拼装画像文本（确定性规则，无模型参与）：
 * 超长一律按字符截断；空白折叠成单空格，避免导出工具留下的换行噪声被嵌入放大。
 */
export function buildRefProfileText(source: {
  readonly title: string;
  readonly chapterTitles: readonly string[];
  readonly excerpts: readonly string[];
}): string {
  const title = source.title.replace(/\s+/gu, ' ').trim().slice(0, TITLE_LINE_MAX_CHARS);
  const titles = source.chapterTitles
    .map((item) => item.replace(/\s+/gu, ' ').trim())
    .filter((item) => item !== '')
    .slice(0, REF_PROFILE_TITLE_SLOTS)
    .map((item) => item.slice(0, 40))
    .join(' / ')
    .slice(0, TITLES_LINE_MAX_CHARS);
  const excerpts = source.excerpts
    .map((item) => item.replace(/\s+/gu, ' ').trim())
    .filter((item) => item !== '')
    .slice(0, REF_PROFILE_EXCERPT_SLOTS)
    .map((item) => item.slice(0, REF_PROFILE_EXCERPT_CHARS));

  const lines: string[] = [];
  lines.push(title === '' ? '（未命名）' : `《${title}》`);
  if (titles !== '') lines.push(`章节标题：${titles}`);
  if (excerpts.length > 0) {
    lines.push('正文节选：');
    lines.push(excerpts.join('\n----\n'));
  }
  return lines.join('\n').slice(0, REF_PROFILE_MAX_CHARS);
}

/** 画像文本指纹：同一模型下指纹相同 = 内容没变，重跑跳过。 */
export function refProfileSourceHash(profileText: string): string {
  return createHash('sha256').update(profileText, 'utf8').digest('hex');
}

export type RefProfileBuildOutcome =
  | { readonly status: 'built'; readonly chars: number }
  | { readonly status: 'unchanged' }
  /** 书已不存在（解析中途被删等）。 */
  | { readonly status: 'no_source' }
  | { readonly status: 'dim_mismatch'; readonly providerDim: number };

/**
 * 为一本书构建画像：取样 → 拼装 → 指纹比对 → 嵌入一次 → upsert。
 *
 * 嵌入失败会直接抛出（调用方决定降级方式）；`no_source` / `unchanged` /
 * `dim_mismatch` 是正常跳过，不是错误。
 */
export async function buildRefProfile(input: {
  readonly store: RefProfileStore;
  readonly provider: EmbeddingProvider;
  readonly refId: string;
}): Promise<RefProfileBuildOutcome> {
  const { store, provider, refId } = input;
  if (provider.dim !== VECTOR_COLUMN_DIM) {
    return { status: 'dim_mismatch', providerDim: provider.dim };
  }
  const source = await store.getRefProfileSource(refId);
  if (source === null) return { status: 'no_source' };
  const profileText = buildRefProfileText(source);
  const sourceHash = refProfileSourceHash(profileText);
  const modelId = provider.modelId ?? null;
  const existing = await store.getRefProfile(refId);
  if (existing !== null && existing.modelId === modelId && existing.sourceHash === sourceHash) {
    return { status: 'unchanged' };
  }
  const embedding = await embedQuery(provider, profileText);
  await store.upsertRefProfile(refId, {
    profileText,
    embedding,
    dim: VECTOR_COLUMN_DIM,
    modelId,
    sourceHash,
  });
  return { status: 'built', chars: profileText.length };
}

export interface RefProfileBackfillResult {
  readonly built: number;
  readonly unchanged: number;
  readonly failed: number;
}

/**
 * 存量补齐：给 ready 但还没有当前模型画像的书批量建画像（一次走完，不重查队列）。
 *
 * 为什么不循环重查：单本失败会让它一直留在「待补」清单里，重查循环就变成死循环。
 * 一轮没补完没关系——下次推荐/解析还会再触发，画像缺失只影响推荐质量，不产生错误状态。
 */
export async function backfillRefProfiles(input: {
  readonly store: RefProfileStore;
  readonly provider: EmbeddingProvider;
  /** 本次最多补多少本（默认 200；本机 128 本实测一轮 3–4 分钟）。 */
  readonly limit?: number;
  readonly onProgress?: (done: number, total: number) => void;
}): Promise<RefProfileBackfillResult> {
  const limit = Math.max(1, input.limit ?? 200);
  const pending = await input.store.listRefsNeedingProfile(input.provider.modelId ?? null, limit);
  let built = 0;
  let unchanged = 0;
  let failed = 0;
  for (let i = 0; i < pending.length; i += 1) {
    const row = pending[i];
    if (row === undefined) continue;
    try {
      const outcome = await buildRefProfile({ store: input.store, provider: input.provider, refId: row.id });
      if (outcome.status === 'built') built += 1;
      else if (outcome.status === 'unchanged') unchanged += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
    input.onProgress?.(i + 1, pending.length);
  }
  return { built, unchanged, failed };
}
