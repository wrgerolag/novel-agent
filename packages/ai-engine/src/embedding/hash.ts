/**
 * 确定性 `hash(text)` 嵌入（S1-QA-04 ③ / S1-AI-03 的测试与基准载体）。
 *
 * 为什么不是「随机向量」：随机向量下 recall@5 与 POC-01 的对照实验全是噪声，
 * 只能测延迟，测不出「向量路与词法路互补」。这里用**有符号特征哈希**：
 * 字符 1/2/3-gram + 拉丁词，哈希到 2560 维后 L2 归一化。相同词/短语共享桶，
 * 余弦相似度随文本重叠单调上升——足以让「检索是否真的工作」可观测。
 *
 * **它不是语义模型**：同义改写（玉佩 vs 那块玉）不会相似。验收报告必须
 * 明确区分「哈希嵌入（工程正确性）」与「真实 API 嵌入（语义质量）」，
 * 不允许拿哈希嵌入的 recall 宣称产品的语义召回能力。
 */
'use strict';

import { cosineSimilarity, l2Normalize } from '../sql/vector';
import type { EmbeddingProvider, EmbeddingResult } from './types';

export const HASH_EMBEDDING_DIM = 2560;

const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const LATIN_WORD = /[a-z0-9]+/gu;

type Feature = readonly [key: string, weight: number];

/** 只保留字母/数字（NFKC 归一 + 小写），避免标点制造大量噪声特征。 */
function featureUnits(text: string): string[] {
  const units: string[] = [];
  for (const ch of text.normalize('NFKC').toLowerCase()) {
    if (LETTER_OR_NUMBER.test(ch)) units.push(ch);
  }
  return units;
}

function featuresOf(text: string): Feature[] {
  const units = featureUnits(text);
  const features: Feature[] = [];
  for (let i = 0; i < units.length; i += 1) {
    features.push([`u:${units[i] ?? ''}`, 1]);
    if (i + 1 < units.length) features.push([`b:${units[i] ?? ''}${units[i + 1] ?? ''}`, 2]);
    if (i + 2 < units.length) {
      features.push([`t:${units[i] ?? ''}${units[i + 1] ?? ''}${units[i + 2] ?? ''}`, 1.5]);
    }
  }
  for (const word of text.normalize('NFKC').toLowerCase().match(LATIN_WORD) ?? []) {
    if (word.length >= 2) features.push([`w:${word}`, 2]);
  }
  return features;
}

/** FNV-1a 32 位（跨 Node 版本稳定；不用 `crypto` 是为了纯函数可单测）。 */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 确定性嵌入：同文本 → 同向量（逐元素相等）。 */
export function hashEmbedding(text: string, dim = HASH_EMBEDDING_DIM): number[] {
  if (!Number.isInteger(dim) || dim <= 0) throw new Error(`嵌入维度非法：${String(dim)}`);
  const vector = new Array<number>(dim).fill(0);
  for (const [key, weight] of featuresOf(text)) {
    const hash = fnv1a(key);
    // 最低位做符号位，其余位落桶：避免「所有特征都加正数」导致向量趋同
    const index = (hash >>> 1) % dim;
    const sign = (hash & 1) === 0 ? 1 : -1;
    vector[index] = (vector[index] ?? 0) + sign * weight;
  }
  const normalized = l2Normalize(vector);
  if (!normalized.some((value) => value !== 0)) (normalized as number[])[0] = 1;
  return normalized;
}

/** 文本相似度（测试用；与 PG 的 `<=>` 余弦距离同口径）。 */
export function hashSimilarity(a: string, b: string, dim = HASH_EMBEDDING_DIM): number {
  return cosineSimilarity(hashEmbedding(a, dim), hashEmbedding(b, dim));
}

export interface HashEmbeddingOptions {
  readonly dim?: number;
  readonly model?: string;
}

/** 测试/基准用 provider：无网络、无 Key、可重复。 */
export function createHashEmbeddingProvider(options: HashEmbeddingOptions = {}): EmbeddingProvider {
  const dim = options.dim ?? HASH_EMBEDDING_DIM;
  const model = options.model ?? `hash-${String(dim)}`;
  return {
    provider: 'deterministic-hash',
    model,
    dim,
    async embed(texts: readonly string[]): Promise<EmbeddingResult> {
      const startedAt = Date.now();
      const vectors = texts.map((text) => hashEmbedding(text, dim));
      const chars = texts.reduce((sum, text) => sum + text.length, 0);
      return {
        vectors,
        // 估算口径与 meter 一致：1 token ≈ 1.7 字；不参与计费
        tokensIn: Math.ceil(chars / 1.7),
        model,
        durationMs: Date.now() - startedAt,
      };
    },
  };
}
