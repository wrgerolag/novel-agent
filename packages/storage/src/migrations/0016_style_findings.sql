-- 0016_style_findings.sql
-- down: DROP INDEX IF EXISTS style_findings_work_status_idx;
--       DROP INDEX IF EXISTS style_findings_chapter_status_idx;
--       DROP INDEX IF EXISTS style_findings_detector_created_idx;
--       DROP INDEX IF EXISTS style_findings_key_idx;
--       DROP TABLE IF EXISTS style_findings;
--
-- S3-AI-03（架构 ADR-23 / 接口 #63，PRD FR-23 P2）：AI 文风风险的**审查项与反馈回流**表。
-- 1) 一条 = 一处可指出的证据（`kind` + 区间 + 引文 + 指标），带当时的分数/分档/置信度快照；
-- 2) `issue_key`（sha256 前 32 位）+ `UNIQUE(work_id, detector_version, issue_key)`：
--    同版本重算不产生第二条，忽略后同键不再提示；
-- 3) `feedback_label`（tp/fp/unsure）供人工判定回流校准集。
-- **不复用 `consistency_issues`**：那张表的 CHECK 取值与「事实一致性」语义绑定，
-- 文风风险是诊断型提示，二者混用会篡改既有 CHECK 语义（ADR-23 决策 4 的硬约束）。
--
-- 表数 55 → 56（55 业务 + `schema_migrations` 账本）。

CREATE TABLE IF NOT EXISTS style_findings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_id          uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  chapter_id       uuid REFERENCES chapters (id) ON DELETE CASCADE,
  version_id       uuid REFERENCES chapter_versions (id) ON DELETE CASCADE,
  kind             text NOT NULL,
  severity         text NOT NULL DEFAULT 'hint' CHECK (severity IN ('hint', 'warn')),
  span_start       integer NOT NULL DEFAULT 0 CHECK (span_start >= 0),
  span_end         integer NOT NULL DEFAULT 0 CHECK (span_end >= span_start),
  quote            text,
  evidence_json    jsonb,
  metric_json      jsonb,
  score            numeric(4, 1) CHECK (score IS NULL OR (score >= 0 AND score <= 100)),
  band             text CHECK (band IS NULL OR band IN ('low', 'watch', 'high', 'very_high')),
  confidence       text CHECK (confidence IS NULL OR confidence IN ('low', 'medium', 'high')),
  detector_version text NOT NULL,
  issue_key        text NOT NULL,
  status           text NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'ignored', 'resolved')),
  ignore_reason    text,
  feedback_label   text CHECK (feedback_label IS NULL OR feedback_label IN ('tp', 'fp', 'unsure')),
  ignored_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS style_findings_key_idx
  ON style_findings (work_id, detector_version, issue_key);
CREATE INDEX IF NOT EXISTS style_findings_work_status_idx
  ON style_findings (work_id, status);
CREATE INDEX IF NOT EXISTS style_findings_chapter_status_idx
  ON style_findings (chapter_id, status)
  WHERE chapter_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS style_findings_detector_created_idx
  ON style_findings (detector_version, created_at DESC);

COMMENT ON TABLE style_findings IS 'S3-AI-03：AI 文风风险审查项（只提示不拦截）；不复用 consistency_issues';
COMMENT ON COLUMN style_findings.issue_key IS 'sha256(chapter_id|version_id|detector_version|kind|span_start|span_end) 前 32 位';
COMMENT ON COLUMN style_findings.score IS '计算当时的风险分快照（0–100，诊断值，非 AI 概率）';
COMMENT ON COLUMN style_findings.ignore_reason IS '忽略必填原因（#63）；空原因拒绝写入';
COMMENT ON COLUMN style_findings.feedback_label IS '人工判定回流：tp/fp/unsure，供季度重校准';
