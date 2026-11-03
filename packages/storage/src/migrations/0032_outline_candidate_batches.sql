-- 0032_outline_candidate_batches.sql
-- down: DROP TABLE IF EXISTS outline_candidate_batches;
--
-- 大纲候选批次：一次生成 N 份候选，作者选定一份后才进入 outlines 版本链。
-- 候选不写 outlines：该表的 draft/superseded 语义是「当前生效版本」，候选只是
-- 待决策材料；混在一起会让版本号、回滚与失效传播都变复杂。
-- 表数 +1 = 58。
CREATE TABLE IF NOT EXISTS outline_candidate_batches (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id           uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  level             text NOT NULL CHECK (level IN ('L0', 'L1', 'L2')),
  parent_outline_id uuid REFERENCES outlines (id) ON DELETE SET NULL,
  prompt_text       text NOT NULL,
  source_json       jsonb NOT NULL DEFAULT '{}'::jsonb,
  candidates_json   jsonb NOT NULL DEFAULT '[]'::jsonb,
  status            text NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed', 'selected', 'expired')),
  selected_ordinal  integer CHECK (selected_ordinal IS NULL OR selected_ordinal > 0),
  outline_id        uuid REFERENCES outlines (id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'selected' OR (selected_ordinal IS NOT NULL AND outline_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS outline_candidate_batches_latest_idx
  ON outline_candidate_batches (work_id, level, created_at DESC);
