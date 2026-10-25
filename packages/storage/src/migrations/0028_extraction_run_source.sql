-- 0028_extraction_run_source.sql
-- down: ALTER TABLE archive_extraction_runs DROP COLUMN IF EXISTS source;
--
-- 断点续跑要靠运行记录判断来源。不能只看收据 `ref_id`：
-- `archive_extraction_steps.ref_id` 是 ON DELETE SET NULL，书删除后整批收据都变 NULL，
-- 会被误判成「自有稿件」。把来源写在运行上，删书也不影响。
-- 存量行为 NULL（旧数据仍可回退到按收据推断）。表数不变（57）。
ALTER TABLE archive_extraction_runs
  ADD COLUMN IF NOT EXISTS source text
  CHECK (source IS NULL OR source IN ('reference', 'own'));
