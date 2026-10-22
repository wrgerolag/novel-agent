-- 0015_chapter_stale.sql
-- down: DROP INDEX IF EXISTS chapters_stale_idx; ALTER TABLE chapters DROP COLUMN IF EXISTS stale_at, DROP COLUMN IF EXISTS stale_reason;
--
-- S2-AI-05：回退（任务检查点/章节版本）后，受影响的后继章节标记 stale。
-- 回退本身不改这些章节的正文；stale 只是提示「上游已变，请复核/重生成」。
-- 表数不变（55）。

ALTER TABLE chapters
  ADD COLUMN IF NOT EXISTS stale_at timestamptz,
  ADD COLUMN IF NOT EXISTS stale_reason text;

CREATE INDEX IF NOT EXISTS chapters_stale_idx
  ON chapters (work_id, chapter_no)
  WHERE stale_at IS NOT NULL;

COMMENT ON COLUMN chapters.stale_at IS 'S2-AI-05：回退导致的上游变更标记（新版本写入/采纳时清除）';
COMMENT ON COLUMN chapters.stale_reason IS 'chapter_rollback / task_rollback / outline_changed';
