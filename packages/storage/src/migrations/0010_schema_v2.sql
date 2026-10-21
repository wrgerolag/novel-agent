-- 0010_schema_v2.sql
-- down: DROP INDEX IF EXISTS chapter_meta_constraint_hash_idx;
--       ALTER TABLE work_settings DROP CONSTRAINT IF EXISTS work_settings_pipeline_shape;
--       ALTER TABLE works DROP CONSTRAINT IF EXISTS works_memory_file_shape;
--
-- schema v2（S2-AI-06 多模型流水线）。**表数不变**（54 张 = 53 业务 + 账本）：
-- v1.5 规划里的列（works.memory_file_json、work_settings.pipeline_json、
-- chapter_meta.constraint_bundle_json/hash、generations.role/cache_prefix_hash/
-- constraint_bundle_hash、usage_ledger.role/cache_*、price_table.cache_hit/peak、
-- consistency_issues.detector 含 fullbook_llm）在建库基线时已包含，此迁移只补：
-- 1) 两个 JSON 列的结构约束（防止流水线配置/记忆文件登记被写成数组或标量）；
-- 2) 巡检结果按约束包追溯的索引（S2-QA-07 需要「同 bundle 的多条 issue」）；
-- 3) schema_version 1 → 2（由迁移器写入 schema_meta）。

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'works_memory_file_shape') THEN
    ALTER TABLE works
      ADD CONSTRAINT works_memory_file_shape
      CHECK (memory_file_json IS NULL OR jsonb_typeof(memory_file_json) = 'object');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'work_settings_pipeline_shape') THEN
    ALTER TABLE work_settings
      ADD CONSTRAINT work_settings_pipeline_shape
      CHECK (pipeline_json IS NULL OR jsonb_typeof(pipeline_json) = 'object');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS chapter_meta_constraint_hash_idx
  ON chapter_meta (constraint_bundle_hash)
  WHERE constraint_bundle_hash IS NOT NULL;

COMMENT ON COLUMN works.memory_file_json IS 'S2-AI-06：{fileId,contentHash,uploadedAt,status,lastError,orphanFileIds}；同一作品仅 1 个 active';
COMMENT ON COLUMN work_settings.pipeline_json IS 'S2-AI-06：{roles:{memory,writer,auditor},mode,checkpointEvery,auditEvery,postAudit,memoryCostCapMicro}';
COMMENT ON COLUMN generations.cache_prefix_hash IS 'S2-AI-06：稳定前缀（L1/L2/L5/世界观）哈希，用于前缀缓存命中核对';
