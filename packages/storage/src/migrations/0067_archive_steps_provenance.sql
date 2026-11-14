-- 0067_archive_steps_provenance.sql
-- C6 增量抽取的判重依据：每条抽取收据带上「当时抽的是哪个版本、哈希是什么」。
-- down: ALTER TABLE archive_extraction_steps DROP COLUMN IF EXISTS version_id;
--       ALTER TABLE archive_extraction_steps DROP COLUMN IF EXISTS content_hash;

-- 增量轮次拿上一轮 completed run 的收据与本批章对比：
-- hash 相同 → 直接复用旧档案（省一次 LLM）；version_id 相同 → 同上（hash 冲突时的另一把尺）。
ALTER TABLE archive_extraction_steps ADD COLUMN IF NOT EXISTS content_hash text;
ALTER TABLE archive_extraction_steps ADD COLUMN IF NOT EXISTS version_id uuid;

-- 增量判重按 (run_id) 找不到快，按章找历史收据需要章号索引：
CREATE INDEX IF NOT EXISTS archive_extraction_steps_chapter_idx
  ON archive_extraction_steps (chapter_no);
