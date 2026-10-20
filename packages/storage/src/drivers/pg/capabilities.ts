/**
 * 存储能力自述（ADR-21 / S1-DATA-02 验收⑤）。
 *
 * 业务层据此选择检索策略（如「有没有 HNSW」决定向量召回走索引还是退化为全量排序），
 * 而不是到处写 `if (storageMode === 'pg')`——那是换实现时最容易漏改的分支。
 */
'use strict';

import type { StorageCapabilities } from '../../repository/ports';

/** PG 实现的能力（vectorIndex 恒为 hnsw：迁移里已建 chunk_vec_hnsw）。 */
export function createPgCapabilities(input: { readonly maxConns?: number } = {}): StorageCapabilities {
  return {
    vectorIndex: 'hnsw',
    jsonb: true,
    trigram: true,
    // 与 pool.ts 的 max=10 一致（AR-11：>20 视为连接泄漏）
    maxConns: input.maxConns ?? 10,
  };
}
