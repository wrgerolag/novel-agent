-- 0049_work_fusion_plan.sql
-- down: ALTER TABLE work_settings DROP COLUMN IF EXISTS fusion_plan_id;
--
-- 作品当前生效的融合方案。放 `work_settings` 而不是只记在 `fusion_plans.status` 上：
-- 每次章正文生成都要读它（决定 sample 段向哪本书取、reference 段怎么分池），
-- 而 settings 已经是那条路径上唯一读一次的配置入口（`imitation_strength` 就在同一行）。
-- 只存 id、不存内容副本：方案改了就是改了，两处内容迟早对不上。
-- ON DELETE SET NULL：删方案不连坐作品设置。
-- 表数不变（59）。
ALTER TABLE work_settings
  ADD COLUMN IF NOT EXISTS fusion_plan_id uuid REFERENCES fusion_plans (id) ON DELETE SET NULL;
