-- 0034_outline_candidate_refine.sql
-- down: DROP INDEX IF EXISTS outline_candidate_batches_base_idx;
--       ALTER TABLE outline_candidate_batches DROP COLUMN IF EXISTS base_outline_id;
--       ALTER TABLE outline_candidate_batches DROP COLUMN IF EXISTS kind;
--
-- 大纲「AI 修改与细化」复用候选批次：
-- - kind：generate = 从提示词生成多份；refine = 针对某份当前大纲生成一份修订稿；
-- - base_outline_id：修订所基于的大纲版本（generate 为 NULL）。
-- 采用仍走 selectOutlineCandidate 的同一事务；表数不变（58）。
ALTER TABLE outline_candidate_batches
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'generate'
  CHECK (kind IN ('generate', 'refine'));

ALTER TABLE outline_candidate_batches
  ADD COLUMN IF NOT EXISTS base_outline_id uuid REFERENCES outlines (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS outline_candidate_batches_base_idx
  ON outline_candidate_batches (base_outline_id, created_at DESC);
