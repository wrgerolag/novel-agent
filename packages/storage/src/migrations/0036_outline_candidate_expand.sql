-- 0036_outline_candidate_expand.sql
-- down: ALTER TABLE outline_candidate_batches DROP CONSTRAINT IF EXISTS outline_candidate_batches_kind_check;
--       ALTER TABLE outline_candidate_batches ADD CONSTRAINT outline_candidate_batches_kind_check
--         CHECK (kind IN ('generate', 'refine'));
--
-- 大纲「展开到下一级」：L0 → L1、L1 → L2 复用候选批次。
-- kind='expand' 的 level 是目标层级，base_outline_id/parent_outline_id 指向来源大纲（已确认）。
-- 表数不变（58）。
ALTER TABLE outline_candidate_batches
  DROP CONSTRAINT IF EXISTS outline_candidate_batches_kind_check;

ALTER TABLE outline_candidate_batches
  ADD CONSTRAINT outline_candidate_batches_kind_check
  CHECK (kind IN ('generate', 'refine', 'expand'));
