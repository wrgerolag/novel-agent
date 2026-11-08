/**
 * L2 章纲补缺（2026-11-08）。
 *
 * 背景：L2 分批生成在模型漏写、中途取消或改纲裁剪后会留下缺号——作者的书规划 200 章、
 * 实际只落了 185 条（116–120、151–160 整段没有章纲）。缺章纲的章号**既写不了**
 * （生成正文必须有章纲）**也补不出**（materialize 只能物化章纲里已有的章），
 * 全书批量生成被永久卡住。
 *
 * 这里只做两件事（纯函数，可单测）：
 * 1. `planOutlineGaps`：全书章号范围 − 已有章号 → 待补区间（相邻缺口合并、按批切分）；
 * 2. `buildOutlineFillGapBlock`：补缺专用的 system 追加块——**围绕全书大纲、衔接前后章**，
 *    追加在模板之后，模板里写什么都覆盖不掉这条约束。
 *
 * 生成与落库在 authoring/runtime 的 `fillOutlineGaps`（走任务、直接补进已确认 L2）。
 */
'use strict';

/** 单次模型调用最多补多少章（与 L2 分批一致：20 章 × 约 180 token 是稳定输出量）。 */
export const FILL_GAP_BATCH_MAX = 20;
/** 一次补缺的章数上限：超过说明章纲要整体重做，「补」已经救不回来。 */
export const FILL_GAP_TOTAL_MAX = 100;

export interface OutlineGapRange {
  readonly startNo: number;
  readonly count: number;
}

/**
 * 在 [startNo, endNo] 内找出缺章，合并成待补区间并按批切分。
 *
 * - `mergeDistance`：两个缺口之间隔着多少个**已有**章仍合并成一段（默认 0 = 只合真正相邻的）。
 *   合并会让模型在连续区间里写，衔接更自然；夹在中间的已有章号不会重复插入
 *   （`appendOutlineChapters` 是 DO NOTHING），代价只是多写一点内容。
 * - 超过 `batchSize` 的区间切段，保证单次调用输出量可控。
 */
export function planOutlineGaps(input: {
  readonly existingChapterNos: readonly number[];
  readonly endNo: number;
  readonly startNo?: number;
  readonly mergeDistance?: number;
  readonly batchSize?: number;
}): readonly OutlineGapRange[] {
  const start = Math.max(1, Math.trunc(input.startNo ?? 1));
  const end = Math.trunc(input.endNo);
  if (!Number.isFinite(end) || end < start) return [];
  const existing = new Set(input.existingChapterNos.filter((no) => Number.isInteger(no) && no >= 1));
  const mergeDistance = Math.max(0, Math.trunc(input.mergeDistance ?? 0));
  const batchSize = Math.max(1, Math.trunc(input.batchSize ?? FILL_GAP_BATCH_MAX));

  const missing: number[] = [];
  for (let no = start; no <= end; no += 1) {
    if (!existing.has(no)) missing.push(no);
  }
  if (missing.length === 0) return [];

  const merged: { from: number; to: number }[] = [];
  for (const no of missing) {
    const last = merged[merged.length - 1];
    // 缺章号之间相隔的已有章数 ≤ mergeDistance → 并进上一段
    if (last !== undefined && no - last.to - 1 <= mergeDistance) last.to = no;
    else merged.push({ from: no, to: no });
  }

  const ranges: OutlineGapRange[] = [];
  for (const range of merged) {
    for (let from = range.from; from <= range.to; from += batchSize) {
      ranges.push({ startNo: from, count: Math.min(batchSize, range.to - from + 1) });
    }
  }
  return ranges;
}

/** 缺口总章数（不合并、不切分）：UI 显示「补 N 章」与上限判定用。 */
export function countOutlineGaps(existingChapterNos: readonly number[], endNo: number, startNo = 1): number {
  const start = Math.max(1, Math.trunc(startNo));
  const end = Math.trunc(endNo);
  if (!Number.isFinite(end) || end < start) return 0;
  const existing = new Set(existingChapterNos.filter((no) => Number.isInteger(no) && no >= 1));
  let count = 0;
  for (let no = start; no <= end; no += 1) {
    if (!existing.has(no)) count += 1;
  }
  return count;
}

/** 章纲锚点（衔接用）：只取必要字段，正文级 detail 不进来。 */
export interface OutlineAnchor {
  readonly chapterNo: number;
  readonly title: string;
  readonly events: readonly string[];
  readonly hook: string;
}

function anchorOf(raw: unknown): OutlineAnchor | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const chapterNo = Number(value['chapterNo']);
  if (!Number.isInteger(chapterNo) || chapterNo < 1) return null;
  const events = Array.isArray(value['events'])
    ? value['events'].filter((item): item is string => typeof item === 'string').slice(0, 4)
    : [];
  return {
    chapterNo,
    title: typeof value['title'] === 'string' ? value['title'] : `第${String(chapterNo)}章`,
    events,
    hook: typeof value['hook'] === 'string' ? value['hook'] : '',
  };
}

function formatAnchor(anchor: OutlineAnchor, relation: '上一章' | '下一章'): string {
  const events = anchor.events.length === 0 ? '（无事件细节）' : anchor.events.join('；');
  return `- ${relation}（第 ${String(anchor.chapterNo)} 章）《${anchor.title}》：${events}${
    anchor.hook === '' ? '' : `；结尾钩子：${anchor.hook}`
  }`;
}

/**
 * 补缺专用的 system 追加块：**追加在七层模板渲染结果之后**（同 buildOutlineRangeBlock 的
 * 做法——模板里写什么都覆盖不掉），把「围绕全书大纲 + 衔接前后章纲」钉死。
 *
 * @param before 缺口前最近一章的章纲（没有则 null：从开篇补）
 * @param after  缺口后最近一章的章纲（没有则 null：补到全书末尾）
 */
export function buildOutlineFillGapBlock(input: {
  readonly startNo: number;
  readonly count: number;
  readonly totalChapters: number;
  readonly theme: string;
  readonly centralConflict: string;
  readonly ending: string;
  readonly volume: { readonly no: number; readonly title: string; readonly coreEvent: string } | null;
  readonly before: OutlineAnchor | null;
  readonly after: OutlineAnchor | null;
}): string {
  const endNo = input.startNo + input.count - 1;
  const lines: string[] = [];
  lines.push('【章纲补缺约束（本批专用，优先级高于模板中的任何泛化要求）】');
  lines.push(
    `本书已有章纲，本次只补第 ${String(input.startNo)}–${String(endNo)} 章（共 ${String(input.count)} 章，全书共 ${String(input.totalChapters)} 章）。`,
  );
  lines.push(
    `所有内容必须围绕全书主题「${input.theme}」与中央冲突「${input.centralConflict}」，结局走向是「${input.ending}」——不得偏离主题，不得写入与结局矛盾的情节。`,
  );
  if (input.volume !== null) {
    lines.push(
      `本章区间属于第 ${String(input.volume.no)} 卷《${input.volume.title}》，本卷核心事件「${input.volume.coreEvent}」不得在本区间内提前完成。`,
    );
  }
  if (input.before !== null) lines.push(formatAnchor(input.before, '上一章'));
  if (input.after !== null) lines.push(formatAnchor(input.after, '下一章'));
  lines.push('衔接要求：');
  lines.push('- 本区间第一章必须自然承接上一章的结尾，不得推翻上一章已发生的事件；');
  lines.push('- 本区间最后一章要能接住下一章的开头，不得抢占或改写下一章已固定的情节；');
  lines.push('- 不得引入与已有章纲冲突的新设定、新人物；需要新人物时只做轻量引入，不改变主线。');
  lines.push('格式要求：');
  lines.push(
    `- 章号必须是第 ${String(input.startNo)}–${String(endNo)} 章，每章一条，不重不漏，不要输出区间之外的章；`,
  );
  lines.push('- 每章的 events 必须写具体发生的事（2–4 条），不得只写「过渡」「铺垫」这类空泛描述；');
  lines.push('- 每章必须有 hook（章末悬念或转折），不得留空。');
  return lines.join('\n');
}

/** 把章纲章节对象收窄成锚点（供调用方从 getOutline 的章节列表里挑前后章）。 */
export function toAnchor(raw: unknown): OutlineAnchor | null {
  return anchorOf(raw);
}

/**
 * 相邻章微调窗口：缺口前后各 1 章（2026-11-08 作者裁决）。
 *
 * 为什么只给窗口内、且**没有正文**的章：改已确认章纲本身是合法操作（走新版本 + 级联），
 * 但一旦那一章已经有正文，改章纲就会让正文与章纲对不上（还会被级联标脏）——
 * 补缺的场景里没必要冒这个险，跳过即可。
 */
export const NEIGHBOR_WINDOW = 1;

/** 一次微调允许的字段：只给「衔接相关」的，避免模型整章重写。 */
export interface NeighborPatch {
  readonly chapterNo: number;
  readonly title: string | null;
  readonly hook: string | null;
  readonly events: readonly string[] | null;
  readonly reason: string;
}

export interface NeighborPatchRejection {
  readonly chapterNo: number;
  readonly reason: string;
}

export interface NeighborPatchResult {
  readonly patches: readonly NeighborPatch[];
  readonly rejected: readonly NeighborPatchRejection[];
}

/** 可微调章的最小信息（现有章纲 + 是否允许改）。 */
export interface NeighborCandidate {
  readonly anchor: OutlineAnchor;
}

/**
 * 补缺提示词里的「相邻章微调」段：追加在 system 末尾。
 *
 * 只给作者允许改编的相邻章（无正文）；明确「不改也行」与 JSON 结构
 * （`payload.neighbors`）——放在 payload 里是因为 generateOutline 的解析只保留
 * payload/chapters，顶层额外字段会被丢掉。
 */
export function buildNeighborPatchBlock(input: {
  readonly neighbors: readonly OutlineAnchor[];
  readonly startNo: number;
  readonly endNo: number;
}): string {
  if (input.neighbors.length === 0) return '';
  const lines: string[] = [];
  lines.push('【相邻章微调（可选，确有必要才改）】');
  lines.push(
    `为了让第 ${String(input.startNo)}–${String(input.endNo)} 章与前后文衔接更自然，可以**小幅微调**下列相邻章：`,
  );
  for (const anchor of input.neighbors) {
    const events = anchor.events.length === 0 ? '（无事件细节）' : anchor.events.join('；');
    lines.push(
      `- 第 ${String(anchor.chapterNo)} 章《${anchor.title}》：现有事件：${events}；章末钩子：${
        anchor.hook === '' ? '（空）' : anchor.hook
      }`,
    );
  }
  lines.push('只允许改与衔接直接相关的部分：');
  lines.push('- hook（章末钩子）可以改写；');
  lines.push(
    '- events 只能在末尾追加 1 条衔接事件，或替换最后 1 条；**已有的其余事件必须原样保留**（不得删除或改写）；',
  );
  lines.push('- title 只在明显与本章内容不符时改，且不得改动章号；');
  lines.push('- 不得改变本章的核心事件，不得引入新人物或新设定；不需要改的章不要出现在结果里。');
  lines.push(
    '把修订放进 **payload.neighbors**（没有要改的就给空数组）：' +
      '{"payload": {"neighbors": [{"chapterNo": ' +
      String(input.neighbors[0]?.chapterNo ?? 1) +
      ', "hook": "改写后的钩子", "events": ["原事件1", "原事件2"], "reason": "为什么改"}]}, "chapters": [...]}',
  );
  return lines.join('\n');
}

/**
 * 校验模型给的相邻章修订：**宁可不改，也不能让模型借机重写**。
 *
 * 规则（不合格的修订整条丢弃，记 rejected 供审计；不阻断补缺本身）：
 * - 章号必须在 allowedNos 内（窗口内 + 无正文 + 章纲里存在）；
 * - title：非空、≤ maxTitleChars（默认 40）；
 * - hook：非空、≤ 120 字；
 * - events：非空字符串数组、1–6 条、条数变化 ≤1、**必须原样保留至少 1 条旧事件**；
 * - 至少一个字段实质变化；reason 必填；
 * - 同一章出现多条修订只取第一条。
 */
export function parseNeighborPatches(input: {
  readonly raw: unknown;
  readonly allowedNos: readonly number[];
  readonly existing: readonly {
    readonly chapterNo: number;
    readonly title: string;
    readonly events: readonly string[];
    readonly hook: string;
  }[];
  readonly maxTitleChars?: number;
}): NeighborPatchResult {
  const patches: NeighborPatch[] = [];
  const rejected: NeighborPatchRejection[] = [];
  if (!Array.isArray(input.raw)) return { patches, rejected };
  const allowed = new Set(input.allowedNos);
  const byNo = new Map(input.existing.map((item) => [item.chapterNo, item]));
  const maxTitle = Math.max(4, Math.trunc(input.maxTitleChars ?? 40));
  const seen = new Set<number>();

  for (const item of input.raw) {
    if (typeof item !== 'object' || item === null) {
      rejected.push({ chapterNo: -1, reason: '修订不是对象' });
      continue;
    }
    const row = item as Record<string, unknown>;
    const chapterNo = Number(row['chapterNo']);
    if (!Number.isInteger(chapterNo)) {
      rejected.push({ chapterNo: -1, reason: 'chapterNo 不是整数' });
      continue;
    }
    if (!allowed.has(chapterNo)) {
      rejected.push({ chapterNo, reason: '不在可微调窗口（或该章已有正文）' });
      continue;
    }
    if (seen.has(chapterNo)) {
      rejected.push({ chapterNo, reason: '同一章出现多条修订，只取第一条' });
      continue;
    }
    const base = byNo.get(chapterNo);
    if (base === undefined) {
      rejected.push({ chapterNo, reason: '章纲里找不到这一章' });
      continue;
    }
    const reason = typeof row['reason'] === 'string' ? row['reason'].trim() : '';
    if (reason === '') {
      rejected.push({ chapterNo, reason: '缺少修订理由' });
      continue;
    }
    let title: string | null = null;
    if (row['title'] !== undefined && row['title'] !== null) {
      const value = typeof row['title'] === 'string' ? row['title'].trim() : '';
      if (value === '' || value.length > maxTitle) {
        rejected.push({ chapterNo, reason: `title 为空或超过 ${String(maxTitle)} 字` });
        continue;
      }
      if (value !== base.title) title = value;
    }
    let hook: string | null = null;
    if (row['hook'] !== undefined && row['hook'] !== null) {
      const value = typeof row['hook'] === 'string' ? row['hook'].trim() : '';
      if (value === '' || value.length > 120) {
        rejected.push({ chapterNo, reason: 'hook 为空或超过 120 字' });
        continue;
      }
      if (value !== base.hook) hook = value;
    }
    let events: string[] | null = null;
    if (row['events'] !== undefined && row['events'] !== null) {
      const rawEvents = Array.isArray(row['events']) ? row['events'] : null;
      const list =
        rawEvents === null
          ? null
          : rawEvents
              .filter((entry): entry is string => typeof entry === 'string')
              .map((entry) => entry.trim())
              .filter((entry) => entry !== '');
      if (list === null || list.length === 0 || list.length > 6) {
        rejected.push({ chapterNo, reason: 'events 不是 1–6 条的非空字符串数组' });
        continue;
      }
      if (Math.abs(list.length - base.events.length) > 1) {
        rejected.push({ chapterNo, reason: 'events 条数变化超过 1 条（只允许追加/替换 1 条）' });
        continue;
      }
      // 必须原样保留至少 1 条旧事件：一条都不保留说明是在整章重写
      const kept = list.some((entry) => base.events.includes(entry));
      if (base.events.length > 0 && !kept) {
        rejected.push({ chapterNo, reason: 'events 没有保留任何原有事件（疑似整章重写）' });
        continue;
      }
      const same = list.length === base.events.length && list.every((entry, index) => entry === base.events[index]);
      if (!same) events = list;
    }
    if (title === null && hook === null && events === null) {
      rejected.push({ chapterNo, reason: '没有实质修改' });
      continue;
    }
    seen.add(chapterNo);
    patches.push({ chapterNo, title, hook, events, reason });
  }
  return { patches, rejected };
}

/** 一组缺口区间 → 可微调的相邻章号（前后各 1 章，去重排序）。 */
export function neighborWindowNos(
  ranges: readonly OutlineGapRange[],
  endNo: number,
  window: number = NEIGHBOR_WINDOW,
): readonly number[] {
  const nos = new Set<number>();
  for (const range of ranges) {
    for (let offset = 1; offset <= window; offset += 1) {
      const before = range.startNo - offset;
      const after = range.startNo + range.count - 1 + offset;
      if (before >= 1) nos.add(before);
      if (after <= endNo) nos.add(after);
    }
  }
  return [...nos].sort((a, b) => a - b);
}
