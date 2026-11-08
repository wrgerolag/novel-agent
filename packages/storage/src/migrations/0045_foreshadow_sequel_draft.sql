-- 0045_foreshadow_sequel_draft.sql
-- down: ALTER TABLE bible_foreshadows DROP COLUMN IF EXISTS origin; ALTER TABLE bible_foreshadows DROP COLUMN IF EXISTS confirmed;
--
-- 续写最要命的一条：原作者挖了什么坑没填。`bible_foreshadows` 本来只有人工入口
-- （全仓非测试代码里对它**没有任何 INSERT**，只有读与版本复制），所以续写作品一进来
-- 线索板就是空的，作者看不见"哪些坑还没还"，模型也没有这份账本可注入。
--
-- 这两列让"机器抽出来的线索"与"作者自己记的线索"能共处一张表而不互相冒充：
--   origin='sequel' + confirmed=false = 模型从原文推断的待确认草稿，作者勾了才算数；
--   存量行一律 origin='manual' / confirmed=true —— 人工写的东西默认就是生效的，
--   不能因为加了列就把用户已有的线索全打成未确认。
-- 为什么不塞进 `entity_proposals`：那张表的 kind CHECK 只有 character/world，
-- 而且它的审批产出是"入设定圣经的实体条目"，伏笔不是实体；硬扩 kind 会把
-- 「批量批准只产一个圣经版本」的既有口径一起拖下水。
-- 表数不变（仍 58）。
ALTER TABLE bible_foreshadows
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'manual'
  CHECK (origin IN ('manual', 'sequel'));

ALTER TABLE bible_foreshadows
  ADD COLUMN IF NOT EXISTS confirmed boolean NOT NULL DEFAULT true;

-- 线索板默认视图就是「待我确认的那几条」
CREATE INDEX IF NOT EXISTS bible_foreshadows_pending_idx
  ON bible_foreshadows (bible_id)
  WHERE confirmed = false;
