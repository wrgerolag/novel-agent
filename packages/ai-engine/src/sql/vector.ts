/**
 * 向量文本化与相似度工具。
 *
 * 约束：
 * - `pgvector` 的参数是文本形式 `'[0.1,0.2,...]'`，必须显式 `$n::halfvec(2560)`；
 * - **拒绝 NaN/Infinity**：它们会被 PG 当成非法向量，报错文案离调用点很远；
 * - 归一化是哈希嵌入的硬要求（否则余弦会被长文本的字数放大）。
 */
'use strict';

/**
 * 转成 pgvector 文本字面量；任何非有限值立即失败（不静默替换成 0）。
 *
 * 量化到 6 位小数：pgvector 的 vector/halfvec 都是 float4/float2 精度（约 7/3 位有效数字），
 * 保留 18 位只会把 5 万块的 INSERT 文本膨胀近一倍（实测对建索引时间影响明显）。
 */
export function toVectorLiteral(values: readonly number[]): string {
  if (values.length === 0) throw new Error('向量维度为 0（嵌入提供者没有返回向量）');
  const parts: string[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value === undefined || !Number.isFinite(value)) {
      throw new Error(`向量第 ${String(i)} 维不是有限数：${String(value)}`);
    }
    parts.push(String(Math.round(value * 1_000_000) / 1_000_000));
  }
  return `[${parts.join(',')}]`;
}

/** L2 归一化（全零向量原样返回，调用方自行决定是否报错）。 */
export function l2Normalize(values: readonly number[]): number[] {
  let sum = 0;
  for (const value of values) sum += value * value;
  if (sum === 0) return [...values];
  const inv = 1 / Math.sqrt(sum);
  return values.map((value) => value * inv);
}

/** 余弦相似度（测试与一次性的嵌入正确性检查用；检索相似度由 PG 计算）。 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new Error(`维度不一致：${String(a.length)} vs ${String(b.length)}`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
