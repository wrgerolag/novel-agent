-- 参考书共享素材池：书从「作品私有」改成「库级资产」。
--
-- 现状：`refs.work_id NOT NULL ... ON DELETE CASCADE`，一本书只属于一个作品；
-- 同一本书要在第二个作品里用，只能重新导入 + 重新嵌入（本地 4B 嵌入每本十几分钟起），
-- 向量库还会存两份。
--
-- 目标（用户口径 2026-10-25）：参考书是素材池，创作时按需挂几本；向量库长期保存书的全部信息。
-- 因此：
--   1. `refs` 去掉 work_id（书不再属于任何单个作品），file_hash 全局唯一（同一本书只存一份）；
--   2. 新增 `work_refs` 关联表承载「哪个作品挂了哪本书 / 是否参与」——`participate` 从 refs 迁到这里；
--   3. `ref_chunks.work_id` 是「按作品缩范围」的冗余列，去作品化后无意义，删；
--   4. `chunk_vec.work_id` 允许为 NULL：参考书向量没有归属作品（作品删除也不该带走书），
--      自有作品向量仍然带 work_id 并随作品级联删除。
--
-- 表数：+1（work_refs）= 57。
-- 有存量参考书时本迁移仍安全：回填 work_refs 后再摘 work_id。

CREATE TABLE IF NOT EXISTS work_refs (
  work_id     uuid NOT NULL REFERENCES works (id) ON DELETE CASCADE,
  ref_id      uuid NOT NULL REFERENCES refs (id) ON DELETE CASCADE,
  participate boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_id, ref_id)
);
CREATE INDEX IF NOT EXISTS work_refs_ref_idx ON work_refs (ref_id);

-- 回填：存量书各自挂到原作品上，参与开关照搬
INSERT INTO work_refs (work_id, ref_id, participate)
SELECT work_id, id, participate
  FROM refs
 WHERE work_id IS NOT NULL
ON CONFLICT (work_id, ref_id) DO NOTHING;

-- refs：唯一键改全库 file_hash；work_id 摘除（先删依赖的约束/索引）
ALTER TABLE refs DROP CONSTRAINT IF EXISTS refs_work_file_hash_key;
CREATE UNIQUE INDEX IF NOT EXISTS refs_file_hash_key ON refs (file_hash);

DROP INDEX IF EXISTS refs_work_status_idx;
CREATE INDEX IF NOT EXISTS refs_status_idx ON refs (status);

ALTER TABLE refs DROP CONSTRAINT IF EXISTS refs_work_id_fkey;
ALTER TABLE refs DROP COLUMN IF EXISTS work_id;
ALTER TABLE refs DROP COLUMN IF EXISTS participate;

-- ref_chunks：冗余 work_id 失去语义
DROP INDEX IF EXISTS ref_chunks_work_idx;
ALTER TABLE ref_chunks DROP COLUMN IF EXISTS work_id;

-- chunk_vec：参考书向量允许无作品归属（作品删除不带走共享向量）
ALTER TABLE chunk_vec ALTER COLUMN work_id DROP NOT NULL;
