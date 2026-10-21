/**
 * 跨章合并与文风定稿（S1-AI-04）。
 *
 * 合并口径：
 * - 人物：同名合并；别名取并集；firstChapterNo 取最小；confidence 取最大；空字段让位。
 * - 关系：三元组去重；confidence 取最大。
 * - 世界观：同名合并。
 * - 剧情梗概：按章拼接，截断到 1000 字（档案是索引，不是全文）。
 * - 文风：LLM 特征与样本合并，数值指标由本地 `computeStyleMetrics` 计算（不让模型编数字）。
 */
'use strict';

import { computeStyleMetrics } from '../style/metrics';
import type {
  ArchiveExtraction,
  ExtractedCharacter,
  ExtractedRelation,
  ExtractedStyle,
  ExtractedWorld,
} from './types';

function mergeText(base: string | null, next: string | null): string | null {
  if (next === null) return base;
  if (base === null) return next;
  return base.includes(next) ? base : `${base}；${next}`;
}

function mergeCharacter(base: ExtractedCharacter, next: ExtractedCharacter): ExtractedCharacter {
  return {
    name: base.name,
    aliases: [...new Set([...base.aliases, ...next.aliases])],
    role: base.role ?? next.role,
    identity: base.identity ?? next.identity,
    traits: base.traits ?? next.traits,
    speech: base.speech ?? next.speech,
    firstChapterNo:
      base.firstChapterNo === null
        ? next.firstChapterNo
        : next.firstChapterNo === null
          ? base.firstChapterNo
          : Math.min(base.firstChapterNo, next.firstChapterNo),
    confidence:
      base.confidence === null
        ? next.confidence
        : next.confidence === null
          ? base.confidence
          : Math.max(base.confidence, next.confidence),
    evidence: base.evidence ?? next.evidence,
  };
}

function mergeWorld(base: ExtractedWorld, next: ExtractedWorld): ExtractedWorld {
  return {
    name: base.name,
    rule: base.rule ?? next.rule,
    taboo: base.taboo ?? next.taboo,
    evidence: base.evidence ?? next.evidence,
  };
}

function mergeStyle(base: ExtractedStyle | null, next: ExtractedStyle | null): ExtractedStyle | null {
  if (next === null) return base;
  if (base === null) return next;
  return {
    pov: base.pov ?? next.pov,
    paragraphRhythm: base.paragraphRhythm ?? next.paragraphRhythm,
    features: [...new Set([...base.features, ...next.features])].slice(0, 8),
    samples: [...base.samples, ...next.samples].slice(0, 5),
    metaphorDensity: base.metaphorDensity ?? next.metaphorDensity,
    idiomDensity: base.idiomDensity ?? next.idiomDensity,
  };
}

/** 把一章的抽取结果并入累计结果（纯函数，返回新对象）。 */
export function mergeExtraction(base: ArchiveExtraction, next: ArchiveExtraction): ArchiveExtraction {
  const characters = new Map<string, ExtractedCharacter>();
  for (const character of base.characters) characters.set(character.name, character);
  for (const character of next.characters) {
    const prior = characters.get(character.name);
    characters.set(character.name, prior === undefined ? character : mergeCharacter(prior, character));
  }

  const relations = new Map<string, ExtractedRelation>();
  for (const relation of base.relations) {
    relations.set(`${relation.fromName}|${relation.relation}|${relation.toName}`, relation);
  }
  for (const relation of next.relations) {
    const key = `${relation.fromName}|${relation.relation}|${relation.toName}`;
    const prior = relations.get(key);
    relations.set(
      key,
      prior === undefined || prior.confidence === null || relation.confidence === null
        ? (prior ?? relation)
        : { ...prior, confidence: Math.max(prior.confidence, relation.confidence) },
    );
  }

  const world = new Map<string, ExtractedWorld>();
  for (const item of base.world) world.set(item.name, item);
  for (const item of next.world) {
    const prior = world.get(item.name);
    world.set(item.name, prior === undefined ? item : mergeWorld(prior, item));
  }

  const summary = mergeText(base.plotSummary, next.plotSummary);
  return {
    plotSummary: summary !== null && summary.length > 1000 ? `${summary.slice(0, 1000)}…` : summary,
    characters: [...characters.values()],
    relations: [...relations.values()],
    world: [...world.values()],
    style: mergeStyle(base.style, next.style),
  };
}

/**
 * 文风定稿：数值指标一律本地计算（避免模型编造），LLM 只保留可执行特征/视角/样本。
 * 样本不足（<200 字）时保留 LLM 特征但数值指标为 null。
 */
export function finalizeStyle(
  style: ExtractedStyle | null,
  sampleText: string,
): ExtractedStyle | null {
  if (style === null) return null;
  if (sampleText.trim().length < 200) return style;
  const metrics = computeStyleMetrics(sampleText).metrics;
  return {
    ...style,
    features:
      style.features.length > 0
        ? style.features
        : [
            `平均句长 ${metrics.avgSentenceLen.toFixed(1)} 字`,
            `句长变异系数 ${metrics.sentenceCv.toFixed(2)}`,
            `对话占比约 ${(metrics.dialogueRatio * 100).toFixed(0)}%`,
          ],
  };
}
