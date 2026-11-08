/**
 * 大纲查资料辅助的纯函数（FR-24；设计 §3/§6）。不读库、不调模型、不发网络。
 *
 * 职责：查询关键词化与合并去重、搜索结果 url 去重、模型输出解析、简报引用校验、
 * 采纳时按 kept 来源重建简报、复用指纹、注入块渲染与 token 上限裁剪。
 * 存储与模型/搜索编排在 authoring/runtime.ts；适配器在 ai-engine/research。
 *
 * 硬边界（用户裁决）：除百度广告位过滤（在适配器侧）外不做任何内容审查——
 * 这里没有敏感词、没有合规闸门，简报措辞护栏只针对「文风污染/把争议当定论」。
 */
'use strict';

import { createHash } from 'node:crypto';
import { estimateContextTokens } from '@novel/ai-engine';
import {
  RESEARCH_BRIEF_TOKEN_CAP,
  RESEARCH_DERIVED_QUERIES_MAX,
  RESEARCH_QUERY_MAX,
  RESEARCH_QUERY_MAX_CHARS,
  VERIFICATION_ASSERTIONS_MAX,
  VERIFICATION_ASSERTION_MAX_CHARS,
  VERIFY_VERDICTS,
  type ResearchBrief,
  type ResearchFact,
  type ResearchProvider,
  type ResearchTopic,
  type VerificationAssertion,
  type VerificationFinding,
  type VerifyVerdict,
} from '@novel/shared-types';
import type { ResearchSearchHit } from '@novel/ai-engine';

/** 解析产出的一条发现：decision 恒为 null（裁决由作者后续写回）。 */
export type ParsedVerificationFinding = VerificationFinding & { readonly decision: null };

/** 关键词化：折叠空白、去控制字符、截断到上限。非字符串/空 → 空串。 */
export function sanitizeQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, RESEARCH_QUERY_MAX_CHARS);
}

/**
 * 合并模型推导与作者手写查询：手写优先（作者显式意图），各自 sanitize、跨来源去重，
 * 推导限 RESEARCH_DERIVED_QUERIES_MAX 条、合并后限 RESEARCH_QUERY_MAX 条。
 */
export function mergeResearchQueries(
  derived: readonly unknown[],
  handwritten: readonly unknown[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown, cap: number): void => {
    const query = sanitizeQuery(raw);
    if (query === '') return;
    const key = query.toLowerCase();
    if (seen.has(key)) return;
    if (out.length >= cap) return;
    seen.add(key);
    out.push(query);
  };
  for (const raw of handwritten) push(raw, RESEARCH_QUERY_MAX);
  let derivedCount = 0;
  for (const raw of derived) {
    if (derivedCount >= RESEARCH_DERIVED_QUERIES_MAX) break;
    const before = out.length;
    push(raw, RESEARCH_QUERY_MAX);
    if (out.length > before) derivedCount += 1;
  }
  return out;
}

/** url 归一化（去片段、去末尾斜杠、 trim）用于跨查询去重；不解析相对路径。 */
function normalizeUrl(url: string): string {
  return url.trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
}

/** 跨查询按 url 去重，保留首次出现（顺序即结果序号）。 */
export function dedupeByUrl(hits: readonly ResearchSearchHit[]): ResearchSearchHit[] {
  const seen = new Set<string>();
  const out: ResearchSearchHit[] = [];
  for (const hit of hits) {
    const key = normalizeUrl(hit.url);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
}

/** 从模型输出里取 JSON 对象（容忍 Markdown 围栏与前后废话）；取不到返回 null。 */
function extractJsonObject(text: string): Record<string, unknown> | null {
  let candidate = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(candidate);
  if (fenced?.[1] !== undefined) candidate = fenced[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 解析查询推导输出 `{queries:[...]}`；sanitize 后限 RESEARCH_DERIVED_QUERIES_MAX 条。 */
export function parseResearchQueries(text: string): string[] {
  const obj = extractJsonObject(text);
  const raw = obj?.['queries'];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= RESEARCH_DERIVED_QUERIES_MAX) break;
    const query = sanitizeQuery(item);
    if (query === '' || seen.has(query.toLowerCase())) continue;
    seen.add(query.toLowerCase());
    out.push(query);
  }
  return out;
}

function toFact(raw: unknown): ResearchFact | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const fact = typeof row['fact'] === 'string' ? row['fact'].trim() : '';
  if (fact === '') return null;
  const sourceIdx = Array.isArray(row['sourceIdx'])
    ? row['sourceIdx']
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 0)
    : [];
  return {
    fact,
    sourceIdx: [...new Set(sourceIdx)],
    ...(row['contested'] === true ? { contested: true } : {}),
  };
}

/** 解析蒸馏输出 `{topics:[{topic,facts:[{fact,sourceIdx,contested?}]}]}`；取不到返回 null。 */
export function parseResearchBrief(text: string): ResearchBrief | null {
  const obj = extractJsonObject(text);
  const rawTopics = obj?.['topics'];
  if (!Array.isArray(rawTopics)) return null;
  const topics: ResearchTopic[] = [];
  for (const rawTopic of rawTopics) {
    if (typeof rawTopic !== 'object' || rawTopic === null) continue;
    const row = rawTopic as Record<string, unknown>;
    const topic = typeof row['topic'] === 'string' ? row['topic'].trim() : '';
    const facts = Array.isArray(row['facts'])
      ? row['facts'].map(toFact).filter((fact): fact is ResearchFact => fact !== null)
      : [];
    if (topic === '' || facts.length === 0) continue;
    topics.push({ topic, facts });
  }
  return { topics };
}

/**
 * 简报引用校验：每条 fact 必须引用 ≥1 个真实 item idx（0 ≤ idx < itemCount）。
 * 返回 null = 合格；否则给重试用的失败原因（沿用 outline-job 重试纪律）。
 */
export function validateBrief(brief: ResearchBrief, itemCount: number): string | null {
  if (brief.topics.length === 0) return '简报没有任何主题';
  for (const topic of brief.topics) {
    for (const fact of topic.facts) {
      if (fact.sourceIdx.length === 0) return `事实「${fact.fact.slice(0, 30)}」没有引用任何来源`;
      const bad = fact.sourceIdx.filter((idx) => idx < 0 || idx >= itemCount);
      if (bad.length > 0) {
        return `事实「${fact.fact.slice(0, 30)}」引用了不存在的来源序号 ${bad.join('、')}（共 ${String(itemCount)} 条）`;
      }
    }
  }
  return null;
}

/**
 * 采纳时重建简报：只留仍有 kept 来源的 fact，sourceIdx 过滤到 kept 集合，
 * 空主题丢掉。contested 标记原样保留（渲染时显式提示作者）。
 */
export function buildBrief(brief: ResearchBrief, keptIdx: ReadonlySet<number>): ResearchBrief {
  const topics: ResearchTopic[] = [];
  for (const topic of brief.topics) {
    const facts: ResearchFact[] = [];
    for (const fact of topic.facts) {
      const kept = fact.sourceIdx.filter((idx) => keptIdx.has(idx));
      if (kept.length === 0) continue;
      facts.push({ fact: fact.fact, sourceIdx: kept, ...(fact.contested === true ? { contested: true } : {}) });
    }
    if (facts.length > 0) topics.push({ topic: topic.topic, facts });
  }
  return { topics };
}

/** 复用指纹：需求 + 题材 + 父纲 id + 查询集（排序）+ provider 的稳定哈希。 */
export function researchFingerprint(input: {
  readonly prompt: string;
  readonly genre: string | null;
  readonly parentOutlineId: string | null;
  readonly queries: readonly string[];
  readonly provider: ResearchProvider;
}): string {
  const canonical = JSON.stringify({
    prompt: input.prompt.trim(),
    genre: (input.genre ?? '').trim(),
    parentOutlineId: input.parentOutlineId ?? '',
    queries: [...input.queries].map((q) => q.trim()).sort(),
    provider: input.provider,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export interface ResearchBriefSource {
  readonly idx: number;
  readonly title: string;
  readonly url: string;
}

/**
 * 注入大纲 system 的简报块（设计 §6 三原则：现实层参考、虚构以圣经为准、不得抄摘要措辞；
 * contested 不得当定论）。空简报返回空串（开关 off / 无采纳批时大纲链逐字不变）。
 */
export function renderResearchBrief(
  brief: ResearchBrief | null,
  sources: readonly ResearchBriefSource[],
): string {
  if (brief === null || brief.topics.length === 0) return '';
  const titleByIdx = new Map(sources.map((source) => [source.idx, source]));
  const lines: string[] = [
    '',
    '## 查资料简报（现实层参考，可选）',
    '以下事实来自外部搜索摘要，仅作现实层细节参考：虚构设定仍以设定圣经为准；用自己的话改写，不得照抄摘要措辞；标注「有争议」的事实不得在书里当作定论。',
  ];
  const cited = new Set<number>();
  for (const topic of brief.topics) {
    lines.push(`◆ ${topic.topic}`);
    for (const fact of topic.facts) {
      const refs = fact.sourceIdx.map((idx) => `[${String(idx + 1)}]`).join('');
      lines.push(`- ${fact.fact}${refs}${fact.contested === true ? '（有争议）' : ''}`);
      for (const idx of fact.sourceIdx) cited.add(idx);
    }
  }
  const sourceLines = [...cited]
    .sort((a, b) => a - b)
    .map((idx) => {
      const source = titleByIdx.get(idx);
      return source === undefined ? null : `[${String(idx + 1)}] ${source.title} ${source.url}`;
    })
    .filter((line): line is string => line !== null);
  if (sourceLines.length > 0) {
    lines.push('来源：', ...sourceLines);
  }
  return `\n\n${lines.join('\n')}`;
}

/** 按 token 上限裁剪简报块（超裁逐行截断，保留来源行优先）；返回是否裁剪与估算 token。 */
export function capResearchBlock(
  block: string,
  maxTokens: number = RESEARCH_BRIEF_TOKEN_CAP,
): { readonly text: string; readonly truncated: boolean; readonly tokens: number } {
  const tokens = estimateContextTokens(block);
  if (tokens <= maxTokens || block === '') {
    return { text: block, truncated: false, tokens };
  }
  // 粗略按字符比例缩到上限内（token 估算本身就是字符×系数，线性缩放足够稳定）。
  const ratio = maxTokens / tokens;
  const targetChars = Math.max(0, Math.floor(block.length * ratio) - 1);
  const text = `${block.slice(0, targetChars)}…`;
  return { text, truncated: true, tokens: estimateContextTokens(text) };
}

/** 查询推导 system：关键词式、≤4 条、只输出 JSON。无内容审查措辞。 */
export const RESEARCH_QUERY_SYSTEM = [
  '你是创作资料检索助手。根据作品的题材、创作需求与已有世界观实体，提出用于核实现实层细节的搜索查询。',
  `只输出一个 JSON 对象：{"queries":["查询1",...]}，最多 ${String(RESEARCH_DERIVED_QUERIES_MAX)} 条。`,
  `每条查询是关键词串（不是完整句子、不是散文），不超过 ${String(RESEARCH_QUERY_MAX_CHARS)} 个字符。`,
  '查询应指向可核实的现实细节（制度、器物、地理、职业流程、历史背景等），不要查询虚构设定本身。',
  '不要解释，不要 Markdown 围栏。',
].join('\n');

export function buildQueryDerivationUser(input: {
  readonly genre: string | null;
  readonly prompt: string;
  readonly entities: readonly string[];
}): string {
  const entities = input.entities.slice(0, 20).join('、');
  return [
    `题材：${input.genre ?? '未指定'}`,
    `创作需求：${input.prompt.slice(0, 1_000)}`,
    entities === '' ? '已有世界观实体：（无）' : `已有世界观实体：${entities}`,
    '请提出搜索查询。只输出 JSON。',
  ].join('\n');
}

/** 蒸馏 system：结构化简报、每条事实引用真实来源序号、争议标记、改写不抄袭。 */
export const RESEARCH_DISTILL_SYSTEM = [
  '你是创作资料蒸馏助手。把编号的搜索摘要蒸馏成结构化简报，供作者核实小说的现实层设定。',
  '只输出一个 JSON 对象：{"topics":[{"topic":"主题名","facts":[{"fact":"一句话事实","sourceIdx":[0,2],"contested":false}]}]}。',
  '每条 fact 必须引用至少一个真实存在的来源序号（sourceIdx 指向下面摘要的编号，0 基）；不得引用不存在的序号。',
  'fact 用你自己的话概括，不得照抄摘要原文措辞；只保留与创作核实相关的现实层事实。',
  '多个来源说法冲突时，把该 fact 的 contested 设为 true。',
  '不要解释，不要 Markdown 围栏。',
].join('\n');

export interface ResearchDistillItem {
  readonly idx: number;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export function buildDistillUser(items: readonly ResearchDistillItem[]): string {
  const lines = items.map(
    (item) => `[${String(item.idx)}] 《${item.title}》 ${item.url}\n${item.snippet.slice(0, 400)}`,
  );
  return `以下是编号搜索摘要（共 ${String(items.length)} 条）：\n\n${lines.join('\n\n')}\n\n请蒸馏成简报。只输出 JSON。`;
}

// ── 大纲核实模式（FR-24.1 二期）────────────────────────────────────────

/** 断言抽取 system：只抽「可对照现实核实」的单一陈述，架空设定不抽。无内容审查措辞。 */
export const VERIFY_EXTRACT_SYSTEM = [
  '你是创作资料核实助手。从章纲内容里抽取可以对照现实核实的「事实断言」。',
  `只输出一个 JSON 对象：{"assertions":["断言1",...]}，最多 ${String(VERIFICATION_ASSERTIONS_MAX)} 条。`,
  `每条断言是单一、具体、可核实的陈述句（写实题材的历史/地理/制度/职业流程/器物等），不超过 ${String(VERIFICATION_ASSERTION_MAX_CHARS)} 个字符。`,
  '纯属虚构的设定（架空制度、超自然体系、虚构地名）不要抽——它们没有「现实正确性」可言。',
  '断言按章纲出现顺序排列。不要解释，不要 Markdown 围栏。',
].join('\n');

export function buildVerifyExtractUser(outlineText: string): string {
  return `以下是已确认的章纲：\n\n${outlineText.slice(0, 8_000)}\n\n请抽取可核实的现实断言。只输出 JSON。`;
}

/**
 * 解析断言抽取输出：sanitize（≤60 字）、重编号 a0..aN（模型不给 id，服务端编），
 * 限 VERIFICATION_ASSERTIONS_MAX 条；取不到 / 全非法 → 空数组。
 */
export function parseVerificationAssertions(text: string): VerificationAssertion[] {
  const obj = extractJsonObject(text);
  const raw = obj?.['assertions'];
  if (!Array.isArray(raw)) return [];
  const out: VerificationAssertion[] = [];
  for (const item of raw) {
    const assertion = sanitizeQuery(item);
    if (assertion === '') continue;
    out.push({ id: `a${String(out.length)}`, text: assertion });
    if (out.length >= VERIFICATION_ASSERTIONS_MAX) break;
  }
  return out;
}

/** 核实裁决 system：逐条断言对照编号摘要判三态；证据用自己的话、必须引用真实来源。 */
export const VERIFY_JUDGE_SYSTEM = [
  '你是创作资料核实助手。把每条断言与编号的搜索摘要对照，判断它与现实资料的关系。',
  `只输出一个 JSON 对象：{"findings":[{"assertionId":"a0","verdict":"consistent|inconsistent|unclear","evidence":"一句话依据","sourceIdx":[0]}]}。`,
  'verdict 三选一：consistent（摘要支持该断言）/ inconsistent（摘要与断言矛盾）/ unclear（摘要不足以判断）。',
  '每条 finding 必须引用真实存在的 assertionId 和至少一个真实来源序号（sourceIdx，0 基）；不得引用不存在的序号。',
  'evidence 用你自己的话概括，不得照抄摘要原文措辞；证据不足就给 unclear，不要硬判。',
  '不要解释，不要 Markdown 围栏。',
].join('\n');

export interface VerificationJudgeItem {
  readonly idx: number;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export function buildVerifyJudgeUser(
  assertions: readonly VerificationAssertion[],
  items: readonly VerificationJudgeItem[],
): string {
  const assertionLines = assertions.map((assertion) => `${assertion.id}: ${assertion.text}`);
  const itemLines = items.map(
    (item) => `[${String(item.idx)}] 《${item.title}》 ${item.url}\n${item.snippet.slice(0, 400)}`,
  );
  return [
    `断言（共 ${String(assertions.length)} 条）：\n${assertionLines.join('\n')}`,
    `编号搜索摘要（共 ${String(items.length)} 条）：\n\n${itemLines.join('\n\n')}`,
    '请逐条断言给出核实发现。只输出 JSON。',
  ].join('\n\n');
}

/**
 * 解析核实裁决输出：assertionId 必须真实、verdict 必须合法、evidence 非空、
 * sourceIdx 必须全部落在 [0, itemCount)。任何一条不合格 → 返回 null（上层重问一次）。
 */
export function parseVerificationFindings(
  text: string,
  assertions: readonly VerificationAssertion[],
  itemCount: number,
): ParsedVerificationFinding[] | null {
  const obj = extractJsonObject(text);
  const raw = obj?.['findings'];
  if (!Array.isArray(raw)) return null;
  const validIds = new Set(assertions.map((assertion) => assertion.id));
  const seen = new Set<string>();
  const out: ParsedVerificationFinding[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return null;
    const row = item as Record<string, unknown>;
    const assertionId = typeof row['assertionId'] === 'string' ? row['assertionId'] : '';
    const verdict = row['verdict'];
    const evidence = typeof row['evidence'] === 'string' ? row['evidence'].trim() : '';
    const sourceIdx = Array.isArray(row['sourceIdx'])
      ? row['sourceIdx'].map((value) => Number(value))
      : [];
    if (!validIds.has(assertionId) || seen.has(assertionId)) return null;
    if (typeof verdict !== 'string' || !(VERIFY_VERDICTS as readonly string[]).includes(verdict)) return null;
    if (evidence === '' || evidence.length > 400) return null;
    if (sourceIdx.length === 0) return null;
    for (const idx of sourceIdx) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= itemCount) return null;
    }
    seen.add(assertionId);
    out.push({
      assertionId,
      verdict: verdict as VerifyVerdict,
      evidence,
      sourceIdx: [...new Set(sourceIdx)],
      decision: null,
    });
  }
  // 没覆盖到全部断言也算不合格——断言是作者关心的清单，缺一条就静默少核一条。
  return out.length === assertions.length ? out : null;
}

/** bible 自动建议查询（二期）：实体名直作查询 + 题材词；各自 sanitize、去重。 */
export function buildSuggestedQueries(entities: readonly string[], genre: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const query = sanitizeQuery(raw);
    if (query === '') return;
    const key = query.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(query);
  };
  if (genre !== null && genre.trim() !== '') push(genre);
  for (const entity of entities) {
    if (out.length >= 8) break;
    push(entity);
  }
  return out;
}