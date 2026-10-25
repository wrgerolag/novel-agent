-- 0027_entity_proposals_per_ref.sql
-- down: DROP INDEX IF EXISTS entity_proposals_work_ref_kind_name_key; ALTER TABLE entity_proposals DROP COLUMN IF EXISTS ref_id; ALTER TABLE entity_proposals ADD CONSTRAINT entity_proposals_work_kind_name_key UNIQUE (work_id, kind, name);
--
-- 参考书多本融合 §4.4：同名提案跨本互相覆盖。
-- 原唯一键 `(work_id, kind, name)` 让两本书的「阿晚」只能留一条，
-- 第二条 `ON CONFLICT DO UPDATE` 把第一条的 payload 合并掉，来源不可见。
-- 给提案加 `ref_id`（自有稿件为 NULL），唯一键按书区分。
--
-- 用 `NULLS NOT DISTINCT`（PG 15+）：自有稿件/合并档案的 NULL 仍算同一来源，
-- 避免 `COALESCE(ref_id, 零值)` 表达式索引在 ON CONFLICT 里写错。
-- 表数不变（57）。
ALTER TABLE entity_proposals
  ADD COLUMN IF NOT EXISTS ref_id uuid REFERENCES refs (id) ON DELETE CASCADE;

ALTER TABLE entity_proposals
  DROP CONSTRAINT IF EXISTS entity_proposals_work_kind_name_key;

CREATE UNIQUE INDEX IF NOT EXISTS entity_proposals_work_ref_kind_name_key
  ON entity_proposals (work_id, ref_id, kind, name) NULLS NOT DISTINCT;
