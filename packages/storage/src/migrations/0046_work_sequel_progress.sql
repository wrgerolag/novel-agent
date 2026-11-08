-- 0046_work_sequel_progress.sql
-- down: ALTER TABLE works DROP COLUMN IF EXISTS sequel_analyzed_chapter_no; ALTER TABLE works DROP COLUMN IF EXISTS sequel_recap_json;
--
-- 续写分析的**进度与产出**落在作品上，理由有两条实测支撑：
-- 1) 一本 200 章的书，梗概抽取按本机实测约 33.5 秒/章要跑近两小时，一次跑不完是常态。
--    没有「扫到第几章」这个游标，续跑就只能从头再烧一遍钱；
--    游标记在作品上而不是任务上：任务记录会被后续任务覆盖，作者换设备/重装后要看的是书。
-- 2) 前情账本（recap）是**跨批合并**的结果，每一批都必须在上一批的账本上续写，
--    否则 200 章跑完会得到十份各自理解全书的矛盾账本。所以账本本身也要落库。
-- 为什么不给 recap 单开一张表：它就是作品的既成事实清单，
-- 硬事实另落 `bible_timeline`（可编辑、可注入），这里只存"合并后的账本快照"与游标。
-- 表数不变（仍 58）。
ALTER TABLE works
  ADD COLUMN IF NOT EXISTS sequel_analyzed_chapter_no integer NOT NULL DEFAULT 0
  CHECK (sequel_analyzed_chapter_no >= 0);

ALTER TABLE works
  ADD COLUMN IF NOT EXISTS sequel_recap_json jsonb;
