-- 0060_work_style_baseline.sql
-- down（人工执行）：
--   ALTER TABLE work_settings DROP COLUMN IF EXISTS style_baseline;
--
-- D2 每作品基线：让「文风漂移」跟作者自己的章比，而不是跟一份跨作者的全局分位比。
--
-- 这是**派生数据、只读缓存**：可由 `POST /works/:id/style-baseline/rebuild` 随时重建，
-- 不参与业务状态机，所以走 jsonb 而不是拆成 typed 列（现存 typed 列都是创作参数）。
--
-- 结构：{ corpusHash, sampleCount, builtAt, quantiles: { <featureId>: number[] }, scoreThresholds }
-- 污染防护：只用 `chapter_versions.origin IN ('human','import')`，或 origin='mixed' 且
-- human_edit_ratio >= 0.3 的章；origin='ai' 一律不进（否则基线会自己向模型收敛）。表数不变。

ALTER TABLE work_settings ADD COLUMN IF NOT EXISTS style_baseline jsonb;

COMMENT ON COLUMN work_settings.style_baseline IS
  '作品自身的人类文风分位（D2）；派生缓存，可由 rebuild 接口重建；origin=ai 的章不得进入';
