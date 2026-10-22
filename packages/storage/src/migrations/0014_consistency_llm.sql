-- 0014_consistency_llm.sql
-- down: DROP INDEX IF EXISTS consistency_issues_key_idx;
--       ALTER TABLE consistency_issues DROP COLUMN IF EXISTS issue_key,
--         DROP COLUMN IF EXISTS ignored_at, DROP COLUMN IF EXISTS calibration_verdict;
--
-- S2-AI-03 校验器 LLM 层 + 忽略回流 + 校准：
-- 1) issue_key：同一问题指纹（work+detector+key 唯一），用于「忽略后同键不再提示」与去重；
-- 2) ignored_at：忽略时点（撤销时清空）；
-- 3) calibration_verdict：人工判定回写（true_positive → resolved / false_positive → ignored）。
-- 表数不变（55）。

ALTER TABLE consistency_issues
  ADD COLUMN IF NOT EXISTS issue_key text,
  ADD COLUMN IF NOT EXISTS ignored_at timestamptz,
  ADD COLUMN IF NOT EXISTS calibration_verdict text
    CHECK (calibration_verdict IS NULL OR calibration_verdict IN ('true_positive', 'false_positive'));

CREATE UNIQUE INDEX IF NOT EXISTS consistency_issues_key_idx
  ON consistency_issues (work_id, detector, issue_key)
  WHERE issue_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS consistency_issues_ignored_idx
  ON consistency_issues (work_id, detector, status)
  WHERE status = 'ignored';

COMMENT ON COLUMN consistency_issues.issue_key IS 'S2-AI-03：问题指纹（dimension+quote+双方依据的 sha256 前 32 位）';
COMMENT ON COLUMN consistency_issues.calibration_verdict IS 'S2-AI-03：人工判定回写（TP/FP），供校准统计';
