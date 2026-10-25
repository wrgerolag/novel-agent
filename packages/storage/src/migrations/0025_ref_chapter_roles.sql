-- 0025_ref_chapter_roles.sql
-- 参考书章节的「角色」标记：召回只取正文。
--
-- 背景：番茄等导出工具会在正文最前面塞一段「书籍信息 + 简介」（书名/作者/字数/章节数），
-- 网文里还夹着「上架感言」「请假条」「求月票」这类运营内容。它们字数通常很短，
-- 向量上与正文高度相似，会挤占参考书片段的名额（实测 12 条里 1 条是书籍信息）。
--
-- 为什么不在切块阶段丢弃：①误判可逆（改标记即可，不必重嵌）；②保留完整性，
-- 章节列表/人工排查还能看到；③过滤在 SQL 里是按章 join 一次，成本可忽略。
--
-- 存量数据：老书的分章结果没有角色信息，且「上架感言」这类标题压根没切成独立章
-- （被并进上一章尾部）。要拿到新口径需要重新解析（删书重导 / 重新触发 ref_parse）。
-- 这里只给默认值，不做猜测性回填——按标题猜会把真章节标成 notice，代价不可逆。

ALTER TABLE ref_chapters
  ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'content';

ALTER TABLE ref_chapters
  DROP CONSTRAINT IF EXISTS ref_chapters_role_check;

ALTER TABLE ref_chapters
  ADD CONSTRAINT ref_chapters_role_check
  CHECK (role IN ('content', 'notice', 'front_matter'));

COMMENT ON COLUMN ref_chapters.role IS
  'content=正文（参与召回）；notice=上架感言/请假/求票等运营内容；front_matter=扉页元数据（书籍信息/简介）';
