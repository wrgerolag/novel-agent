/**
 * 向量维度一致性判定（S1-INF-03 验收⑤ 的纯逻辑）。
 *
 * 从 ops/reindex-vectors.ts 提取，便于单测覆盖「维度不一致必须明确拒绝」——
 * 两种维度混库会让检索静默塌召回（架构 §11 检索降级三档不允许静默）。
 */
'use strict';

/** 维度快照：schema_meta.vector_dim 哨兵 + chunk_vec.embedding 列实际维度。 */
export interface DimensionSnapshot {
  readonly sentinelDim: number | null;
  readonly columnDim: number | null;
}

/** 判定结论：ok 或带明确原因的拒绝。 */
export type DimensionVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * 判定维度是否一致。
 * - 两个都为 null → schema 未初始化（reindex 无对象）
 * - 只有一个有值 → 半初始化状态，拒绝（无法自证一致）
 * - 相等 → ok
 * - 不等 → 明确拒绝，原因含两个维度值
 */
export function judgeDimensions(snapshot: DimensionSnapshot): DimensionVerdict {
  const { sentinelDim, columnDim } = snapshot;
  if (sentinelDim === null && columnDim === null) {
    return {
      ok: false,
      reason:
        'schema 未初始化（schema_meta.vector_dim 与 chunk_vec.embedding 均不存在）——reindex 无对象；请先 pnpm db:init 并由 S1-DATA-01 完成迁移',
    };
  }
  if (sentinelDim === null || columnDim === null) {
    return {
      ok: false,
      reason: `维度哨兵不完整（schema_meta.vector_dim=${String(sentinelDim)}，chunk_vec.embedding=${String(columnDim)}）——拒绝在无法自证一致的状态下重建索引`,
    };
  }
  if (sentinelDim !== columnDim) {
    return {
      ok: false,
      reason: `维度不一致——schema_meta.vector_dim=${sentinelDim} 与 chunk_vec.embedding=vector(${columnDim}) 不符；两种维度混库会导致检索静默塌召回（§11），请先做维度迁移（ADR-05）再重算`,
    };
  }
  return { ok: true };
}
