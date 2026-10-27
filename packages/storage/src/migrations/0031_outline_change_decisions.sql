-- 0031_outline_change_decisions.sql
-- down: ALTER TABLE outline_change_requests DROP COLUMN IF EXISTS outline_id; ALTER TABLE outline_change_requests DROP COLUMN IF EXISTS applied_json;
--
-- 契约 §6.3 #44「改纲提案 → 用户确认 → 更新后续章纲」补实现（L-20 裁决为「接线」）。
-- 原表只有 `original_json` / `proposed_json`，两件事记不下：
-- ① `partial` 采纳的是作者改过的**子集**，不记「实际生效内容」就等于没实现 partial——
--    提案原文要留着对比（那是智能体的建议），生效内容另存一列；
-- ② 采纳会经 `updateOutline` 产出一个**新的大纲版本**（draft + version 递增），
--    不记是哪一版，事后无法回答「这次改纲到底改了哪份纲」。
-- `outline_id` 用 `ON DELETE SET NULL`：删作品/删大纲不该连带抹掉一条审批历史
-- （与 §10 EX-16「回退后继续生成」的可追溯要求同向）。
-- 表数不变（57）。
ALTER TABLE outline_change_requests
  ADD COLUMN IF NOT EXISTS applied_json jsonb;

ALTER TABLE outline_change_requests
  ADD COLUMN IF NOT EXISTS outline_id uuid REFERENCES outlines (id) ON DELETE SET NULL;
