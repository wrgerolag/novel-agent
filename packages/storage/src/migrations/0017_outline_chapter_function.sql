-- 0017_outline_chapter_function.sql
-- down: ALTER TABLE outline_chapters DROP COLUMN IF EXISTS function;
--
-- 批次 3.1：章纲加「章功能」列（过渡/蓄势/爆发/揭示/回收 等）。
-- 口径：**开放文本 + UI 给枚举建议**，不加 CHECK——作家的章功能命名会比五个词多，
-- 硬枚举会把工具变成监工（v2 报告「标注是诊断不是枷锁」）。
-- 表数不变（56 = 55 业务 + 账本）：只加列，不加表。

ALTER TABLE outline_chapters
  ADD COLUMN IF NOT EXISTS function text;

COMMENT ON COLUMN outline_chapters.function IS
  '批次 3.2：章功能（开放文本，建议值：过渡/蓄势/爆发/揭示/回收）；章纲生成时产出，供章节树与节奏视图使用';
