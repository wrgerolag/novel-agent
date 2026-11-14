-- 0064_generation_stage_timings.sql
-- down（人工执行）：
--   ALTER TABLE generations DROP COLUMN IF EXISTS stage_timings_json;
--
-- S-13 阶段耗时归因：现在只能回答「这一章 210 秒」，答不出「主笔 120s / 修订 60s / 巡检 30s」。
-- 本列由现有埋点直接汇总，不新增任何模型调用。
--
-- 结构：{ "queueMs": 0, "writerMs": 121000, "styleCheckMs": 18, "reviseMs": 60000, "auditMs": 30000 }
-- 各段之和 ≈ 端到端（差额落在未归因的收尾，UI 显示为「其他」）。表数不变。

ALTER TABLE generations ADD COLUMN IF NOT EXISTS stage_timings_json jsonb;

COMMENT ON COLUMN generations.stage_timings_json IS
  '阶段耗时分解（S-13）：queue/writer/styleCheck/revise/audit，毫秒';
