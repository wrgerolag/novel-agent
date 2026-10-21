-- 0007_exports_imports.sql
-- S1-API-03：导出任务表 + 导入文件/章节/提交状态列（接口 #49/#50）。

CREATE TABLE IF NOT EXISTS exports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id      uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  format       text NOT NULL CHECK (format IN ('txt', 'docx', 'epub')),
  status       text NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  scope_json   jsonb NOT NULL DEFAULT '{"scope":"all"}'::jsonb,
  options_json jsonb,
  progress     integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  file_path    text,
  file_name    text,
  size_bytes   bigint,
  word_count   integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  error_code   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exports_work_created_idx ON exports (work_id, created_at DESC);

ALTER TABLE imports ADD COLUMN IF NOT EXISTS file_path text;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS file_hash text;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS format text;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS word_count integer NOT NULL DEFAULT 0;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS strategy text;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS chapters_json jsonb;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS error_code text;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS committed_at timestamptz;
