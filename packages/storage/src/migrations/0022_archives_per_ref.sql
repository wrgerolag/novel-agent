-- 参考书多本融合 ③：档案按书分档。
--
-- 此前 `startArchiveExtraction` 把作品内所有 ready 参考书的章节一次喂进同一次抽取，
-- 合并端再按「同名」去重：A 书的「沈砚」与 B 书的「沈砚」并成一条，
-- 文风特征与样本被跨本平均（`merge.ts` 里 features 截 8、samples 截 5）。
-- 给 `archives` 加 `ref_id` 归属，抽取按书分组，每本各得一份档案。
--
-- 唯一键从 `(work_id, version)` 改为 `(work_id, ref_id 补零, version)`：
-- 版本号变成「本书的第几版」，跨本不再互相占号。
-- 存量行 `ref_id` 为 NULL（合并档案与自有稿件档案），补零值后与旧约束等价。表数不变。
ALTER TABLE archives ADD COLUMN IF NOT EXISTS ref_id uuid REFERENCES refs (id) ON DELETE CASCADE;

ALTER TABLE archives DROP CONSTRAINT IF EXISTS archives_work_version_key;

CREATE UNIQUE INDEX IF NOT EXISTS archives_work_ref_version_key
  ON archives (work_id, COALESCE(ref_id, '00000000-0000-0000-0000-000000000000'::uuid), version);
