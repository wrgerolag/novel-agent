-- 0057_work_style_preset.sql
-- down（人工执行）：
--   ALTER TABLE work_settings DROP COLUMN IF EXISTS style_preset;
--
-- 作品级风格预设（2026-11-08 反AI味扩充的接线）：null = 不使用预设（默认链路）。
-- 列不加 CHECK 约束：预设 id 集合由 prompt-kit `STYLE_PRESETS` 定义，
-- 消费端按 id 查卡、查不到即忽略（等于无预设），避免「加一张预设卡就要改数据库约束」。
-- 设置写入侧（authoring runtime）负责校验 id 合法性。表数不变。

ALTER TABLE work_settings ADD COLUMN IF NOT EXISTS style_preset text;
