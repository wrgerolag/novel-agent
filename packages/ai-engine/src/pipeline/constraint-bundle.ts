/**
 * `ChapterConstraintBundle` 契约（S2-AI-06；ADR-22 第 5 条）。
 *
 * 为什么必须严格：
 * - 它是记忆官 → 主笔的唯一交接物，字段漂移会让主笔拿到「看起来像约束、实际无意义」的文本；
 * - 未来剧情一旦混进来，主笔会提前写掉后面的钩子（**不可逆的剧情事故**）；
 * - token 上限 3K 决定长篇成本，超了必须按优先级裁剪，但 `mustNot` 永不裁。
 *
 * 解析策略：宽松取 JSON（去 markdown 围栏 / 截取首个平衡对象）→ zod 严格校验 → 未来剧情检查
 * → 超限裁剪。任何一步失败抛 `ConstraintBundleError`，由调用方降级（不阻塞主笔）。
 */
'use strict';

import { createHash } from 'node:crypto';

import { z } from 'zod';

export const CONSTRAINT_BUNDLE_VERSION = 1 as const;
export const DEFAULT_MAX_BUNDLE_TOKENS = 3_000;

const evidenceSchema = z
  .strictObject({
    chapterNo: z.number().int().positive(),
    quote: z.string().min(1).max(300),
  });

const mustKeepSchema = z
  .strictObject({
    kind: z.enum(['character', 'world', 'timeline', 'relation']),
    subject: z.string().min(1).max(60),
    fact: z.string().min(1).max(300),
    evidence: evidenceSchema,
  });

const mustNotSchema = z
  .strictObject({
    kind: z.enum(['ooc', 'contradiction', 'early_payoff']),
    subject: z.string().min(1).max(60),
    rule: z.string().min(1).max(300),
    evidence: evidenceSchema,
  });

const timelineSchema = z
  .strictObject({
    chapterNo: z.number().int().positive(),
    event: z.string().min(1).max(300),
    evidence: evidenceSchema,
  });

const foreshadowSchema = z
  .strictObject({
    label: z.string().min(1).max(120),
    setChapterNo: z.number().int().positive(),
    plannedPayoffChapterNo: z.number().int().positive().nullable(),
    evidence: evidenceSchema,
  });

const recentEventSchema = z
  .strictObject({
    chapterNo: z.number().int().positive(),
    summary: z.string().min(1).max(300),
    evidence: evidenceSchema,
  });

const voiceSchema = z
  .strictObject({
    pov: z.string().max(60).optional(),
    tone: z.string().max(120).optional(),
    samples: z.array(z.string().min(1).max(800)).max(3).optional(),
  });

export const constraintBundleSchema = z
  .strictObject({
    schemaVersion: z.literal(CONSTRAINT_BUNDLE_VERSION),
    chapterNo: z.number().int().positive(),
    mustKeep: z.array(mustKeepSchema).max(40),
    mustNot: z.array(mustNotSchema).max(30),
    timeline: z.array(timelineSchema).max(40),
    openForeshadows: z.array(foreshadowSchema).max(30),
    recentEvents: z.array(recentEventSchema).max(20),
    voice: voiceSchema,
    confidence: z.number().min(0).max(1),
    warnings: z.array(z.string().max(200)).max(10),
  });

export type ConstraintBundle = z.infer<typeof constraintBundleSchema>;
export type ConstraintEvidence = z.infer<typeof evidenceSchema>;

export type ConstraintBundleErrorCode = 'E_CONSTRAINT_INVALID' | 'E_CONSTRAINT_OVERSIZE';

export class ConstraintBundleError extends Error {
  readonly code: ConstraintBundleErrorCode;

  constructor(code: ConstraintBundleErrorCode, message: string, readonly issues: readonly string[] = []) {
    super(message);
    this.name = 'ConstraintBundleError';
    this.code = code;
  }
}

/** 稳定 JSON（键排序），用于哈希与缓存前缀比较。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

/** 约束包哈希（写入 `chapter_meta.constraint_bundle_hash` / `generations.constraint_bundle_hash`）。 */
export function constraintBundleHash(bundle: ConstraintBundle): string {
  return createHash('sha256').update(canonicalJson(bundle), 'utf8').digest('hex');
}

/** token 估算（PRD 口径 1 token ≈ 1.7 字；JSON 键也计入，取上界）。 */
export function constraintBundleTokens(bundle: ConstraintBundle): number {
  return Math.max(1, Math.ceil(canonicalJson(bundle).length / 1.7));
}

/** 宽松取 JSON：去 markdown 围栏、取首个平衡的 `{...}`。 */
export function extractJsonObject(text: string): unknown {
  let body = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(body);
  if (fenced !== null && fenced[1] !== undefined) body = fenced[1].trim();
  const start = body.indexOf('{');
  if (start === -1) throw new ConstraintBundleError('E_CONSTRAINT_INVALID', '输出中没有 JSON 对象');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < body.length; index += 1) {
    const char = body[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(body.slice(start, index + 1)) as unknown;
    }
  }
  throw new ConstraintBundleError('E_CONSTRAINT_INVALID', 'JSON 对象不完整（括号未闭合）');
}

function allEvidenceChapters(bundle: ConstraintBundle): readonly number[] {
  const chapters: number[] = [];
  for (const item of bundle.mustKeep) chapters.push(item.evidence.chapterNo);
  for (const item of bundle.mustNot) chapters.push(item.evidence.chapterNo);
  for (const item of bundle.timeline) chapters.push(item.evidence.chapterNo, item.chapterNo);
  for (const item of bundle.openForeshadows) chapters.push(item.evidence.chapterNo, item.setChapterNo);
  for (const item of bundle.recentEvents) chapters.push(item.evidence.chapterNo, item.chapterNo);
  return chapters;
}

/** 未来剧情检查：除「计划回收章」外，任何章号不得大于当前章。 */
function assertNoFuture(bundle: ConstraintBundle, chapterNo: number): void {
  const offenders = allEvidenceChapters(bundle).filter((value) => value > chapterNo);
  if (offenders.length > 0) {
    throw new ConstraintBundleError(
      'E_CONSTRAINT_INVALID',
      `约束包含当前章之后的剧情（章号 ${offenders.slice(0, 5).join(',')} > ${String(chapterNo)}）`,
      offenders.map((value) => `chapterNo ${String(value)} > ${String(chapterNo)}`),
    );
  }
  for (const foreshadow of bundle.openForeshadows) {
    if (foreshadow.setChapterNo > chapterNo) {
      throw new ConstraintBundleError('E_CONSTRAINT_INVALID', '伏笔埋设章号晚于当前章');
    }
  }
}

/**
 * 超限裁剪：必须保留 `mustNot`；依次压缩 recentEvents（保留最新 4）、openForeshadows（保留前 5）、
 * mustKeep（保留前 10）、timeline（保留前 5）。仍超限 → oversize。
 */
export function trimConstraintBundle(
  bundle: ConstraintBundle,
  maxTokens = DEFAULT_MAX_BUNDLE_TOKENS,
): { bundle: ConstraintBundle; trimmed: boolean } {
  let current = bundle;
  let trimmed = false;
  const within = (): boolean => constraintBundleTokens(current) <= maxTokens;
  if (within()) return { bundle: current, trimmed };
  trimmed = true;
  if (current.recentEvents.length > 4) {
    current = { ...current, recentEvents: current.recentEvents.slice(-4) };
    if (within()) return { bundle: current, trimmed };
  }
  if (current.openForeshadows.length > 5) {
    current = { ...current, openForeshadows: current.openForeshadows.slice(0, 5) };
    if (within()) return { bundle: current, trimmed };
  }
  if (current.mustKeep.length > 10) {
    current = { ...current, mustKeep: current.mustKeep.slice(0, 10) };
    if (within()) return { bundle: current, trimmed };
  }
  if (current.timeline.length > 5) {
    current = { ...current, timeline: current.timeline.slice(0, 5) };
    if (within()) return { bundle: current, trimmed };
  }
  if (!within()) {
    throw new ConstraintBundleError(
      'E_CONSTRAINT_OVERSIZE',
      `约束包裁剪到上限仍超 ${String(maxTokens)} token（mustNot/必须保留项过大）`,
    );
  }
  return { bundle: current, trimmed };
}

export interface ParseBundleOptions {
  readonly chapterNo?: number;
  readonly maxTokens?: number;
}

/**
 * 校验并规范化约束包。失败抛 `ConstraintBundleError`（调用方转为 `E_MEMORY_DEGRADED`）。
 */
export function parseConstraintBundle(
  raw: unknown,
  options: ParseBundleOptions = {},
): { bundle: ConstraintBundle; tokens: number; trimmed: boolean; hash: string } {
  const parsed = constraintBundleSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConstraintBundleError(
      'E_CONSTRAINT_INVALID',
      '约束包不符合 schema',
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const bundle = parsed.data;
  if (options.chapterNo !== undefined && bundle.chapterNo !== options.chapterNo) {
    throw new ConstraintBundleError(
      'E_CONSTRAINT_INVALID',
      `约束包章号 ${String(bundle.chapterNo)} ≠ 当前章 ${String(options.chapterNo)}`,
    );
  }
  assertNoFuture(bundle, bundle.chapterNo);
  const { bundle: trimmedBundle, trimmed } = trimConstraintBundle(
    bundle,
    options.maxTokens ?? DEFAULT_MAX_BUNDLE_TOKENS,
  );
  return {
    bundle: trimmedBundle,
    tokens: constraintBundleTokens(trimmedBundle),
    trimmed,
    hash: constraintBundleHash(trimmedBundle),
  };
}

/** 从模型输出文本解析（宽松取 JSON → 严格校验）。 */
export function parseConstraintBundleText(
  text: string,
  options: ParseBundleOptions = {},
): { bundle: ConstraintBundle; tokens: number; trimmed: boolean; hash: string } {
  return parseConstraintBundle(extractJsonObject(text), options);
}

/**
 * 约束包分节渲染（唯一渲染点）。
 *
 * 分成「一节一条上下文条目」而不是整块文本：`ContextAssembler` 的 manifest 要按条目计数，
 * 且 `constraint` 是必需段（不裁），分节后「哪一类约束占了多少 token」在清单里可见。
 */
export function constraintBundleSections(
  bundle: ConstraintBundle,
): { readonly key: string; readonly text: string }[] {
  const sections: { key: string; text: string }[] = [];

  const mustNot = [`【硬约束（必须遵守，违反视为改剧情）】`];
  for (const item of bundle.mustNot) {
    mustNot.push(`- 禁止[${item.kind}] ${item.subject}：${item.rule}（依据第 ${String(item.evidence.chapterNo)} 章）`);
  }
  sections.push({ key: 'mustNot', text: mustNot.join('\n') });

  if (bundle.mustKeep.length > 0) {
    const lines = ['【必须保持】'];
    for (const item of bundle.mustKeep) {
      lines.push(`- ${item.subject}｜${item.fact}（第 ${String(item.evidence.chapterNo)} 章）`);
    }
    sections.push({ key: 'mustKeep', text: lines.join('\n') });
  }

  if (bundle.timeline.length > 0) {
    const lines = ['【时间线（只到当前章）】'];
    for (const item of bundle.timeline) {
      lines.push(`- 第 ${String(item.chapterNo)} 章：${item.event}`);
    }
    sections.push({ key: 'timeline', text: lines.join('\n') });
  }

  if (bundle.openForeshadows.length > 0) {
    const lines = ['【未回收伏笔（不得提前回收）】'];
    for (const item of bundle.openForeshadows) {
      lines.push(
        `- ${item.label}（埋于第 ${String(item.setChapterNo)} 章，计划 ${
          item.plannedPayoffChapterNo === null ? '未定' : `第 ${String(item.plannedPayoffChapterNo)} 章`
        } 回收）`,
      );
    }
    sections.push({ key: 'openForeshadows', text: lines.join('\n') });
  }

  if (bundle.recentEvents.length > 0) {
    const lines = ['【近期事件】'];
    for (const item of bundle.recentEvents.slice(-6)) {
      lines.push(`- 第 ${String(item.chapterNo)} 章：${item.summary}`);
    }
    sections.push({ key: 'recentEvents', text: lines.join('\n') });
  }

  if (bundle.voice.pov !== undefined || bundle.voice.tone !== undefined) {
    sections.push({
      key: 'voice',
      text: `【叙述声音】${bundle.voice.pov ?? ''}${bundle.voice.tone === undefined ? '' : ` / ${bundle.voice.tone}`}`,
    });
  }

  return sections;
}

/** 渲染成给主笔的紧凑文本（不含未来剧情；mustNot 永远完整）。 */
export function renderConstraintBundle(bundle: ConstraintBundle): string {
  return constraintBundleSections(bundle).map((section) => section.text).join('\n');
}
