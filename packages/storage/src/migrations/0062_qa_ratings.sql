-- 0062_qa_ratings.sql
-- down（人工执行）：
--   DROP TABLE IF EXISTS qa_ratings;
--
-- S-04 盲评采集：PRD 唯一验收口径（真人感 ≥60%、Wilson 下限 ≥50%、κ≥0.6）此前没有工具，
-- 只有 `eval/src/qa04-prepare.ts` 备料。本表存「一对样本里哪边更像人写」的单次判断。
--
-- 设计要点：
-- - `pair_id` 由准备阶段生成（同一对样本跨轮次稳定），用于重测 κ；
-- - `left_ref` / `right_ref` 只存样本指纹（不含来源），评分时 UI 不知道哪边是 AI；
-- - `rater_id` 单人自用固定 'owner'，字段留着以便将来多人；
-- - 不做外键到 chapter_versions：样本可能来自参考稿或外部文本，约束会逼着造空行。
--
-- **本迁移新增 1 张表**（表数 +1，见 storage/schema-meta.ts 的 EXPECTED_BUSINESS_TABLE_COUNT）。

CREATE TABLE IF NOT EXISTS qa_ratings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id         uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  pair_id         text NOT NULL,
  left_ref        text NOT NULL,
  right_ref       text NOT NULL,
  winner          text NOT NULL CHECK (winner IN ('left', 'right', 'tie')),
  confidence      text NOT NULL DEFAULT 'medium' CHECK (confidence IN ('low', 'medium', 'high')),
  rater_id        text NOT NULL DEFAULT 'owner',
  duration_ms     integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  -- 样本侧的事实（评分时不展示，用于事后相关性分析）
  left_label      text,
  right_label     text,
  left_score      double precision,
  right_score     double precision,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS qa_ratings_work_pair_idx ON qa_ratings (work_id, pair_id);
CREATE INDEX IF NOT EXISTS qa_ratings_work_created_idx ON qa_ratings (work_id, created_at DESC);
