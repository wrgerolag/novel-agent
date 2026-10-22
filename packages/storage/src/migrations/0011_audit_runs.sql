-- 0011_audit_runs.sql
-- down: ALTER TABLE consistency_issues DROP COLUMN IF EXISTS audit_run_id;
--       DROP TABLE IF EXISTS audit_runs;
--
-- S2-API-03（架构接口 59）：
-- 1) `audit_runs`：巡检运行记录（任务 + 范围 + 结果摘要 + 约束包 hash + 跨章引用），
--    供 `GET /audits/{id}` 返回；巡检**不改变章节状态**。
-- 2) `consistency_issues.audit_run_id`：把巡检产出绑定到运行，便于按次查询与追溯。
--
-- 表数 54 → 55（54 业务 + 账本）。

CREATE TABLE IF NOT EXISTS audit_runs (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id                  uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  task_id                  uuid REFERENCES tasks (id) ON DELETE SET NULL,
  status                   text NOT NULL DEFAULT 'queued'
                           CHECK (status IN ('queued', 'running', 'completed', 'skipped', 'failed')),
  scope                    text NOT NULL DEFAULT 'fullbook'
                           CHECK (scope IN ('fullbook')),
  from_chapter             integer CHECK (from_chapter IS NULL OR from_chapter > 0),
  to_chapter               integer CHECK (to_chapter IS NULL OR to_chapter > 0),
  issue_count              integer NOT NULL DEFAULT 0 CHECK (issue_count >= 0),
  constraint_bundle_hash   text,
  cross_chapter_refs_json  jsonb,
  summary                  text,
  model_name               text,
  cost_micro               bigint NOT NULL DEFAULT 0 CHECK (cost_micro >= 0),
  duration_ms              integer,
  error_code               text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  finished_at              timestamptz
);
CREATE INDEX IF NOT EXISTS audit_runs_work_created_idx
  ON audit_runs (work_id, created_at DESC);

ALTER TABLE consistency_issues
  ADD COLUMN IF NOT EXISTS audit_run_id uuid REFERENCES audit_runs (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS consistency_issues_audit_run_idx
  ON consistency_issues (audit_run_id)
  WHERE audit_run_id IS NOT NULL;

COMMENT ON TABLE audit_runs IS 'S2-API-03：全书巡检运行（GET /audits/{id} 的数据源）；巡检只追加问题，不改章节状态';
COMMENT ON COLUMN consistency_issues.audit_run_id IS 'S2-API-03：巡检产出绑定的运行 ID（手工/规则校验为 NULL）';
