-- 嵌入升级 ①：`chunk_vec.embedding` 从 `vector(1024)` 改为 `halfvec(2560)`。
--
-- 背景（docs/向量库与嵌入升级-实施方案-v1.md）：换本地 Qwen3-Embedding-4B（原生 2560 维，
-- halfvec 半精度存储）。pgvector 的 HNSW 索引维度上限是 `vector` 2000 / `halfvec` 4000
-- （8KB page 限制），2560 维必须用 halfvec 才能建索引——不是省空间的偏好，是硬约束。
--
-- 为什么现在做：库里零真实向量。`vector` 的维度是列类型的一部分，有数据后改维度只能走
-- 「新列 + 分批回填 + 原子切换」；此刻改是零成本窗口。
--
-- 本迁移只做一件事：列类型 / dim 约束 / 索引 opclass / schema_meta 四处同步。
-- 表数不变。
--
-- 注意：`ef_construction` 从 64 提到 128（生产起点）。`m=16` 不变。

-- ① 有存量向量时拒绝（cast 会把 1024 维向量静默截断/报错，不如在这里明确拦住）
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM chunk_vec;
  IF n > 0 THEN
    RAISE EXCEPTION 'chunk_vec 有 % 行存量向量，不能就地改维度；请走 ops/reindex-vectors.ts 的新列切换流程', n;
  END IF;
END $$;

-- ② 先摘索引再改类型（否则 ALTER TYPE 会连带重建一次旧索引，白做功）
DROP INDEX IF EXISTS chunk_vec_hnsw;

-- ③ 列类型：vector(1024) → halfvec(2560)
ALTER TABLE chunk_vec
  ALTER COLUMN embedding TYPE halfvec(2560) USING embedding::halfvec(2560);

-- ④ dim 列与 CHECK 同口径（`dim` 是写入侧的冗余留痕，必须与列类型一致）
ALTER TABLE chunk_vec DROP CONSTRAINT IF EXISTS chunk_vec_dim_check;
ALTER TABLE chunk_vec ALTER COLUMN dim SET DEFAULT 2560;
UPDATE chunk_vec SET dim = 2560 WHERE dim <> 2560;
ALTER TABLE chunk_vec ADD CONSTRAINT chunk_vec_dim_check CHECK (dim = 2560);

-- ⑤ HNSW 索引：opclass 必须与列类型匹配（halfvec_cosine_ops）
CREATE INDEX IF NOT EXISTS chunk_vec_hnsw ON chunk_vec
  USING hnsw (embedding halfvec_cosine_ops) WITH (m = 16, ef_construction = 128);

-- ⑥ 启动口径（dim.ts 的三向校验读这里）
UPDATE schema_meta SET value = '2560', updated_at = now() WHERE key = 'vector_dim';
