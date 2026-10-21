-- 0009_archive_extraction.sql
-- down: DROP TABLE entity_proposals; DROP TABLE archive_extraction_steps; DROP TABLE archive_extraction_runs;
--
-- S1-AI-04（PRD v1.3 FR-02）：
-- 1) 抽取运行与逐章效果收据（A-10）：断点续跑与「哪章没抽出来」可回答；
-- 2) 实体提案（A-08 最小版）：AI 抽出的新实体先待确认，审批后才进设定圣经。

CREATE TABLE IF NOT EXISTS archive_extraction_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id          uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  task_id          uuid REFERENCES tasks (id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'completed', 'failed')),
  total_chapters   integer NOT NULL DEFAULT 0 CHECK (total_chapters >= 0),
  done_chapters    integer NOT NULL DEFAULT 0 CHECK (done_chapters >= 0),
  skipped_chapters integer NOT NULL DEFAULT 0 CHECK (skipped_chapters >= 0),
  error_code       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE INDEX IF NOT EXISTS archive_extraction_runs_work_idx
  ON archive_extraction_runs (work_id, created_at DESC);

CREATE TABLE IF NOT EXISTS archive_extraction_steps (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       uuid NOT NULL REFERENCES archive_extraction_runs (id) ON DELETE CASCADE,
  ref_id       uuid REFERENCES refs (id) ON DELETE SET NULL,
  chapter_no   integer NOT NULL CHECK (chapter_no > 0),
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'running', 'done', 'skipped', 'failed')),
  attempt      integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  items_json   jsonb,
  tokens_in    integer NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out   integer NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  duration_ms  integer,
  error_code   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT archive_extraction_steps_key UNIQUE (run_id, ref_id, chapter_no)
);
CREATE INDEX IF NOT EXISTS archive_extraction_steps_run_idx
  ON archive_extraction_steps (run_id, chapter_no);

CREATE TABLE IF NOT EXISTS entity_proposals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id            uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  run_id             uuid REFERENCES archive_extraction_runs (id) ON DELETE SET NULL,
  kind               text NOT NULL CHECK (kind IN ('character', 'world')),
  name               text NOT NULL,
  payload_json       jsonb NOT NULL,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'approved', 'rejected')),
  resolved_entity_id uuid,
  decided_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT entity_proposals_work_kind_name_key UNIQUE (work_id, kind, name)
);
CREATE INDEX IF NOT EXISTS entity_proposals_work_status_idx
  ON entity_proposals (work_id, status, created_at DESC);
