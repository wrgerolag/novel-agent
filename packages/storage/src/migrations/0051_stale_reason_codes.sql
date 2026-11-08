-- 0051_stale_reason_codes.sql
-- down: ALTER TABLE chapters DROP CONSTRAINT IF EXISTS chapters_stale_reason_code;
--       ALTER TABLE chapters ALTER COLUMN stale_reason DROP DEFAULT;
--       ALTER TABLE outlines DROP CONSTRAINT IF EXISTS outlines_invalidated_reason_code;
--       ALTER TABLE entity_proposals DROP CONSTRAINT IF EXISTS entity_proposals_status_check;
--       ALTER TABLE entity_proposals ADD CONSTRAINT entity_proposals_status_check
--         CHECK (status IN ('pending', 'approved', 'rejected'));
--
-- 「失效原因」从自由中文串改成码值字典。取证：同一件事三套写法并存——
--   · server `chapter/runtime.ts` 手动复核传中文整句「设定「某某」变更，需复核」；
--   · server 回退传码值 `chapter_rollback`；
--   · storage 任务回退传码值 `task_rollback`；
--   · storage 下级大纲连带失效把中文「上级大纲已更新」直接写进 SQL；
--   · `error_code` 里还存过裸 SQLSTATE `23503`。
-- 后果不是不好看：界面要按原因决定「显示什么文案、给不给重写入口」，中文串永远匹配不上，
-- 于是这些标记在界面上等于只有一枚灰点，作者看不出为什么被标脏、该去改什么。
-- 迁移前先把库里的中文规范化成码值（本机实测 45 章的 stale_reason 全为 null，
-- 但别人的库里确实写过中文串），再加 CHECK——此后加原因必须同时改这里与界面文案表，
-- 不允许再出现「一处一个说法」。表数不变（59）。

-- ① chapters.stale_reason：只有这四个来源，其余（含历史中文串）归入设定变更复核。
UPDATE chapters
   SET stale_reason = 'setting_changed'
 WHERE stale_reason IS NOT NULL
   AND stale_reason NOT IN ('chapter_rollback', 'task_rollback', 'outline_changed', 'setting_changed');

ALTER TABLE chapters
  ADD CONSTRAINT chapters_stale_reason_code
  CHECK (stale_reason IS NULL OR stale_reason IN ('chapter_rollback', 'task_rollback', 'outline_changed', 'setting_changed'));

-- ② outlines.invalidated_reason：目前唯一的生产者是「上级大纲确认后下级连带失效」。
UPDATE outlines
   SET invalidated_reason = 'parent_outline_changed'
 WHERE invalidated_reason IS NOT NULL
   AND invalidated_reason <> 'parent_outline_changed';

ALTER TABLE outlines
  ADD CONSTRAINT outlines_invalidated_reason_code
  CHECK (invalidated_reason IS NULL OR invalidated_reason IN ('parent_outline_changed'));

-- ③ entity_proposals.status 加 'expired'：重新抽取档案必须能把上一轮还没裁决的提案作废。
--    这张表有 UNIQUE (work_id, kind, name)，新一轮抽取会把同名提案 UPSERT 回来，
--    但上一轮抽出、这一轮没再抽出的实体会永远挂在 pending，作者可以照着旧证据点「批准」，
--    把已经不存在于新书档里的设定写进圣经。作废是这一步唯一的收口。
ALTER TABLE entity_proposals DROP CONSTRAINT entity_proposals_status_check;
ALTER TABLE entity_proposals
  ADD CONSTRAINT entity_proposals_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'expired'));
