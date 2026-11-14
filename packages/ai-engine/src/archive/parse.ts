/**
 * 档案 JSON 解析与规整（S1-AI-04）。
 *
 * 模型输出不可信：允许 ```json 包裹、允许缺字段、允许字符串数字。
 * 这里做**结构校验与归一化**，解析失败返回 reason 供重试/跳过判定。
 */
'use strict';

import { JsonPayloadError, extractJsonSlice, parseJsonPayload } from '../util/json-payload';

import type {
  ArchiveExtraction,
  ExtractedCharacter,
  ExtractedRelation,
  ExtractedStyle,
  ExtractedWorld,
} from './types';

export type ParseArchiveResult =
  | { readonly ok: true; readonly value: ArchiveExtraction }
  | { readonly ok: false; readonly reason: string };

function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function numberOf(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function confidenceOf(value: unknown): number | null {
  const parsed = numberOf(value);
  if (parsed === null) return null;
  return Math.min(1, Math.max(0, parsed));
}

function evidenceOf(value: unknown, chapterNo: number): ExtractedCharacter['evidence'] {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const no = numberOf(raw.chapterNo) ?? chapterNo;
  const quote = textOf(raw.quote);
  return quote === null ? { chapterNo: no } : { chapterNo: no, quote };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => textOf(item)).filter((item): item is string => item !== null);
}

function normalizeCharacter(raw: Record<string, unknown>, chapterNo: number): ExtractedCharacter | null {
  const name = textOf(raw.name);
  if (name === null) return null;
  const aliases = stringArray(raw.aliases).filter((alias) => alias !== name);
  return {
    name,
    aliases: [...new Set(aliases)],
    role: textOf(raw.role),
    identity: textOf(raw.identity),
    traits: textOf(raw.traits),
    speech: textOf(raw.speech),
    firstChapterNo: numberOf(raw.firstChapterNo),
    confidence: confidenceOf(raw.confidence),
    evidence: evidenceOf(raw.evidence, chapterNo),
  };
}

function normalizeRelation(raw: Record<string, unknown>, chapterNo: number): ExtractedRelation | null {
  const fromName = textOf(raw.fromName);
  const relation = textOf(raw.relation);
  const toName = textOf(raw.toName);
  if (fromName === null || relation === null || toName === null) return null;
  return {
    fromName,
    relation,
    toName,
    confidence: confidenceOf(raw.confidence),
    evidence: evidenceOf(raw.evidence, chapterNo),
  };
}

function normalizeWorld(raw: Record<string, unknown>, chapterNo: number): ExtractedWorld | null {
  const name = textOf(raw.name);
  if (name === null) return null;
  return {
    name,
    rule: textOf(raw.rule),
    taboo: textOf(raw.taboo),
    evidence: evidenceOf(raw.evidence, chapterNo),
  };
}

function normalizeStyle(raw: unknown): ExtractedStyle | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const features = stringArray(value.features).slice(0, 8);
  const samples = stringArray(value.samples).slice(0, 5);
  const pov = textOf(value.pov);
  const rhythm = textOf(value.paragraphRhythm);
  if (features.length === 0 && samples.length === 0 && pov === null && rhythm === null) return null;
  return {
    pov,
    paragraphRhythm: rhythm,
    features,
    samples,
    metaphorDensity: numberOf(value.metaphorDensity),
    idiomDensity: numberOf(value.idiomDensity),
  };
}

/**
 * 模型偷懒时会写一行省略号占位（实测 ch14：`"aliases": [...],` 之后紧跟一行 `"..."`），
 * 整份 JSON 因此语法不合法、整章档案被判报废。这里只在**首次解析失败后**做一次窄口径修补：
 * ① 删掉「整行只有一个字符串、且内容是省略号类占位」的行；
 * ② 去掉因此暴露出来的、紧贴 `}` / `]` 的尾逗号（合法 JSON 不存在这种逗号）。
 * 数组里合法的整行字符串（例如 `style.samples` 的每条原文）不匹配占位模式，不会被误删。
 */
const ELISION_LINE = /^\s*"(?:\.{2,}|…+|etc\.?|等等?|省略[^"]{0,6}|其余略)"\s*,?\s*$/u;

export function repairElisions(text: string): string {
  const kept = text
    .split('\n')
    .filter((line) => !ELISION_LINE.test(line))
    .join('\n');
  return kept.replace(/,(\s*[}\]])/gu, '$1');
}

/** 从模型输出中提取 JSON 并归一化；失败返回 reason（供重试与 skipped 收据判定）。 */
export function parseArchiveJson(text: string, chapterNo: number): ParseArchiveResult {
  // P1-3：围栏与括号配对走统一实现；本模块只保留「省略行」这条领域修补。
  // 只有「真的没有 JSON」才判 no-json-object；括号不配对 / 语法错仍带原始原因，
  // 否则收据上看不出是模型写坏了还是压根没照格式回。
  let candidate: string;
  try {
    candidate = extractJsonSlice(text, { expect: 'object' });
  } catch (error) {
    if (error instanceof JsonPayloadError && error.code === 'E_JSON_MISSING') {
      return { ok: false, reason: 'no-json-object' };
    }
    return {
      ok: false,
      reason: `json:${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let raw: unknown;
  try {
    raw = parseJsonPayload(candidate, { expect: 'object' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const repaired = repairElisions(candidate);
    if (repaired === candidate) return { ok: false, reason: `json:${message}` };
    try {
      raw = parseJsonPayload(repaired, { expect: 'object' });
    } catch {
      return { ok: false, reason: `json:${message}` };
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: 'not-object' };
  }
  const object = raw as Record<string, unknown>;
  const characters = Array.isArray(object.characters)
    ? object.characters
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item) => normalizeCharacter(item, chapterNo))
        .filter((item): item is ExtractedCharacter => item !== null)
    : [];
  const relations = Array.isArray(object.relations)
    ? object.relations
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item) => normalizeRelation(item, chapterNo))
        .filter((item): item is ExtractedRelation => item !== null)
    : [];
  const world = Array.isArray(object.world)
    ? object.world
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item) => normalizeWorld(item, chapterNo))
        .filter((item): item is ExtractedWorld => item !== null)
    : [];

  return {
    ok: true,
    value: {
      plotSummary: textOf(object.plotSummary),
      characters,
      relations,
      world,
      style: normalizeStyle(object.style),
    },
  };
}
