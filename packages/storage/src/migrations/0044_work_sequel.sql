-- 0044_work_sequel.sql
-- down: ALTER TABLE works DROP COLUMN IF EXISTS origin_kind; ALTER TABLE works DROP COLUMN IF EXISTS sequel_source_json;
--
-- 续写（FR-12 增强）：作品需要一个「正文来源」标记，否则界面与生成期都无法回答
-- 「前 46 章不是我写的」。为什么不能只靠 `chapters.origin='import'` 判断：
-- 那是逐章事实，工作台/大纲页每处都要扫全表才能得出「这本作品是续写来的」，
-- 而续写分析（前情账本/未回收线索/叙事基准）与章号偏移都是**作品级**决策。
-- sequel_source_json 存源书事实（哪本参考书或哪次导入、落地了多少章、末章号），
-- 参考书被别的作品挂着或日后摘除时，续写来源仍可追溯。
-- 表数不变（仍 58 = 57 业务表 + schema_migrations）。
ALTER TABLE works
  ADD COLUMN IF NOT EXISTS origin_kind text NOT NULL DEFAULT 'new'
  CHECK (origin_kind IN ('new', 'sequel'));

ALTER TABLE works
  ADD COLUMN IF NOT EXISTS sequel_source_json jsonb;

-- 作品库要按来源分流（新建/续写两套流程入口），量小但每次列表都读
CREATE INDEX IF NOT EXISTS works_origin_kind_idx ON works (origin_kind) WHERE deleted_at IS NULL;
