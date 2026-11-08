-- 0050_work_stats_live.sql
-- down: ALTER TABLE works ADD COLUMN word_count_cached integer NOT NULL DEFAULT 0,
--              ADD COLUMN chapter_count_cached integer NOT NULL DEFAULT 0;
--
-- 删掉 works 上的两个「缓存计数列」。取证：全仓（storage / server / ops / ui）对这两列
-- 只有 SELECT 与 INSERT，**没有任何 UPDATE 写入方**（唯一写过它们的是 ops/fixtures-demo.ts
-- 里的一次性重算，只在造数据时执行）。而 UI 作品库把它们当事实显示：
-- 总字数、每本「N 字 / M 章」、完成度百分比。本机实测 3/9 本失真（一部 30 章 95459 字
-- 的书，缓存列仍是 0/0）——作者看到的字数是错的。
--
-- 判据本身可派生：chapters.word_count 在每次落稿时维护，章数就是 chapters 行数，
-- 且 chapters_work_order_idx (work_id, order_index) 让按作品聚合走索引。
-- 所以把真源收回派生路径（存储层用 LEFT JOIN LATERAL 现算），列删除后
-- 「写了缓存列才算对」这类漂移不可能再发生。表数不变（59）。
ALTER TABLE works DROP COLUMN IF EXISTS word_count_cached;
ALTER TABLE works DROP COLUMN IF EXISTS chapter_count_cached;
