-- 0063_work_experiments.sql
-- down（人工执行）：
--   ALTER TABLE work_settings DROP COLUMN IF EXISTS experiments;
--
-- S-12 实验开关单一落点：每加一个试验开关（窗口级修订、声音卡、个人词表、多样性提示）
-- 此前都要一次迁移 + 三处断言。核心语义（autonomy_mode / imitation_strength / style_preset）
-- 继续用 typed 列；本列只放**实验性、可丢弃**的布尔开关，由 API 边界用 zod 白名单校验。
--
-- 结构：{ "windowedRevision": true, "voiceCards": false, "personalLexicon": false, "diversity": false }
-- 转正（用满一个版本）后再提升为独立 typed 列。表数不变。

ALTER TABLE work_settings ADD COLUMN IF NOT EXISTS experiments jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN work_settings.experiments IS
  '实验性开关（S-12）：白名单见 server/authoring/experiments.ts；转正后提升为独立列';
