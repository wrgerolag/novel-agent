-- 0005_archives_row_version.sql
-- S1-API-01：接口 #16（保存人工编辑后的档案新版本）要求 row_version 乐观锁。
-- archives 表在 0001 中只有 (work_id, version) 唯一键，没有并发编辑保护；
-- 这里补一列，语义与 works/chapters 一致（更新影响 0 行 → 409 E_STATE_CONFLICT）。
ALTER TABLE archives ADD COLUMN IF NOT EXISTS row_version integer NOT NULL DEFAULT 0;
