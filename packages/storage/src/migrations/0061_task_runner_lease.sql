-- 0061_task_runner_lease.sql
-- down（人工执行）：
--   DROP INDEX IF EXISTS tasks_queued_claim_idx;
--   ALTER TABLE tasks DROP COLUMN IF EXISTS requeue_count;
--   ALTER TABLE tasks DROP COLUMN IF EXISTS lease_until;
--   ALTER TABLE tasks DROP COLUMN IF EXISTS runner_id;
--
-- S-01 「继续」改为重新入队（requeue）的执行体租约。
--
-- 背景：`status='running'` 同时被当成「有人正在跑」和「作者希望它跑」。resume 只改状态、
-- 不唤起执行体，60 秒后被对账按 E_QUEUE_LOST 暂停——按钮是假动作。
--
-- 现在把两件事拆开：
-- - `status='queued'` 表示「等执行体领取」（tasks 的 CHECK 本来就有这个值）；
-- - `runner_id` / `lease_until` 表示「谁在跑、租约到什么时候」，由执行器原子领取时写入；
-- - 对账只处理「running 且 lease_until 过期」的任务，退回 queued 而不是直接 paused；
-- - `requeue_count` 限制自动退回次数，用尽才 paused（避免坏任务无限重试）。
--
-- 表数不变。

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS runner_id text;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS lease_until timestamptz;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS requeue_count integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN tasks.runner_id IS '当前持有执行体的进程标识（S-01）；NULL = 无人执行';
COMMENT ON COLUMN tasks.lease_until IS '执行体租约到期时间；过期由对账退回 queued';
COMMENT ON COLUMN tasks.requeue_count IS '自动退回队列的次数，用尽后不再自动重试';

-- 领取扫描：只扫 queued，partial index 比全表 (status, created_at) 更小
CREATE INDEX IF NOT EXISTS tasks_queued_claim_idx ON tasks (created_at)
  WHERE status = 'queued';
