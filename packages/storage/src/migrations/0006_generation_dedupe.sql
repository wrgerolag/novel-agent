-- 0006_generation_dedupe.sql
-- S1-API-02 / EX-15：同一章 + 同一 Idempotency-Key 只允许一条生成记录。
-- 幂等键由服务层加 5 分钟时间桶（key#bucket），因此这里的唯一约束不会永久锁死复用。
CREATE UNIQUE INDEX IF NOT EXISTS ux_generation_dedupe
  ON generations (chapter_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

-- 任务详情/取消时按 task_id 反查生成记录。
CREATE INDEX IF NOT EXISTS generations_task_idx ON generations (task_id);
