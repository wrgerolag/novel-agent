-- 参考书多本融合 ②：`refs.participate` = 本书是否参与档案抽取与生成期召回。
--
-- PRD FR-05 的「参考书数量 1–10」此前只是声明值：设置页写得进去，检索与生成从不读取，
-- 设 2 本与设 10 本实际注入内容完全相同。有了逐本开关，数量才成为真约束。
-- 默认 true = 存量作品的书继续全部参与，行为不变。表数不变。
ALTER TABLE refs ADD COLUMN IF NOT EXISTS participate boolean NOT NULL DEFAULT true;

-- 「取参与中的书 id」是每次生成都要走的热路径（按 work 缩范围）
CREATE INDEX IF NOT EXISTS refs_work_participate_idx ON refs (work_id, participate);
