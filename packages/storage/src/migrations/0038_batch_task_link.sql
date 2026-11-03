-- 0038_batch_task_link.sql
-- down: DROP INDEX IF EXISTS outline_candidate_batches_task_idx; ALTER TABLE outline_candidate_batches DROP COLUMN task_id;
--
-- 批次要能回答「这次生成挂在哪个任务上、还在不在跑」。
-- 前端此前只靠 `candidates_json = '[]'` 判断，切页/刷新后无法区分
-- 「正在生成」（要接着盯）与「从没生成过」（该显示空态），作者因此以为进度丢了。

ALTER TABLE outline_candidate_batches
  ADD COLUMN IF NOT EXISTS task_id uuid REFERENCES tasks (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS outline_candidate_batches_task_idx
  ON outline_candidate_batches (task_id);
