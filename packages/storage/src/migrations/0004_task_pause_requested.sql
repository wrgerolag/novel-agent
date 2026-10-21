-- 0004_task_pause_requested.sql
-- S1-AI-08 / ADR-07：暂停在章边界生效。
-- 不能在生成中直接把 tasks.status 置 paused——当前章的章边界事务要求 task 为 running，
-- 否则「草稿完整」的承诺会被破坏。pause_requested 是请求标记，Runner 在单元边界消费。
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS pause_requested boolean NOT NULL DEFAULT false;
