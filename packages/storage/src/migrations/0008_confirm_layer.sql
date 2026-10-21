-- 0008_confirm_layer.sql
-- down: DROP TABLE recovery_candidates; DROP TRIGGER review_snapshots_no_update; DROP TABLE review_snapshots;
--       ALTER TABLE generations DROP COLUMN stale_reason, DROP COLUMN result_version_id, DROP COLUMN base_version_id;
--       ALTER TABLE chapter_versions DROP COLUMN word_count_unit, DROP COLUMN state;
--
-- PRD v1.3（Pagekin 对标）的「人类确认层」四件事：
-- 1) FR-09 源稿冻结：generations.base_version_id / result_version_id / stale_reason
-- 2) FR-08 修订稿 pending 态：chapter_versions.state
-- 3) FR-09 字数口径版本化：chapter_versions.word_count_unit
-- 4) FR-07 审稿清单不可变快照：review_snapshots（仅禁 UPDATE；作品级联删除仍允许）
-- 5) FR-16 失败产物不污草稿：recovery_candidates
--
-- 口径：本迁移不改表数口径（新增 2 张表，schema_version 仍为 1；表数由 README 另行维护）。

ALTER TABLE chapter_versions
  ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'normal'
    CHECK (state IN ('normal', 'pending', 'merged', 'discarded'));

ALTER TABLE chapter_versions
  ADD COLUMN IF NOT EXISTS word_count_unit text NOT NULL DEFAULT 'cjk-v1';

-- 说明：`current/superseded` 不落 state —— 「当前版本」以 chapters.current_version_id 为唯一事实源，
-- 避免两个字段各说各话。state 只表达例外：pending（待合并修订稿）/ discarded（已丢弃）。

CREATE INDEX IF NOT EXISTS chapter_versions_pending_idx
  ON chapter_versions (chapter_id, created_at DESC)
  WHERE state = 'pending';

ALTER TABLE generations
  ADD COLUMN IF NOT EXISTS base_version_id uuid REFERENCES chapter_versions (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS result_version_id uuid REFERENCES chapter_versions (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS stale_reason text;

-- 审稿清单不可变快照：确认一次 = 插入一行；原始 AI 校验记录（consistency_issues）永不修改。
CREATE TABLE IF NOT EXISTS review_snapshots (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id           uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  chapter_id        uuid NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
  source_version_id uuid NOT NULL REFERENCES chapter_versions (id) ON DELETE CASCADE,
  source_review_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  items_json        jsonb NOT NULL,
  guidance          text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS review_snapshots_chapter_created_idx
  ON review_snapshots (chapter_id, created_at DESC);

-- 只禁 UPDATE：删除由作品级联删除承担（删除作品是显式授权动作）。
CREATE OR REPLACE FUNCTION review_snapshots_no_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'review_snapshots 不可变（PRD FR-07）：请创建新快照';
END;
$$;

DROP TRIGGER IF EXISTS review_snapshots_no_update ON review_snapshots;
CREATE TRIGGER review_snapshots_no_update
  BEFORE UPDATE ON review_snapshots
  FOR EACH ROW EXECUTE FUNCTION review_snapshots_no_update();

-- 恢复候选：失败/中断的生成产物落这里，不进入正式草稿；用户显式「继续/复制/丢弃」。
CREATE TABLE IF NOT EXISTS recovery_candidates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id         uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  chapter_id      uuid NOT NULL REFERENCES chapters (id) ON DELETE CASCADE,
  generation_id   uuid REFERENCES generations (id) ON DELETE SET NULL,
  kind            text NOT NULL DEFAULT 'draft' CHECK (kind IN ('draft', 'batch')),
  partial_text    text NOT NULL,
  base_version_id uuid REFERENCES chapter_versions (id) ON DELETE SET NULL,
  source_hash     text,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resumed', 'discarded')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS recovery_candidates_work_status_idx
  ON recovery_candidates (work_id, status, created_at DESC);
