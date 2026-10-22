-- 0012_prompt_versions.sql
-- down: DROP INDEX IF EXISTS prompt_templates_work_key_idx; DROP INDEX IF EXISTS prompt_templates_global_key_idx;
--       DELETE FROM prompt_templates WHERE key IN ('L1.system','L2.style','L4.chapter_draft','L5.negative') AND scope='global';
--
-- S2-AI-02 提示词版本库：
-- 1) 模板唯一性：全局按 (layer,key)、作品内按 (work_id,layer,key)（partial unique，NULL 不参与）；
-- 2) 播种 4 个内置模板（L1/L2/L4/L5）各 v1，并把 current_version_id 指向 v1。
-- 表数不变（55 = 54 业务 + 账本）。

CREATE UNIQUE INDEX IF NOT EXISTS prompt_templates_global_key_idx
  ON prompt_templates (layer, key)
  WHERE scope = 'global';

CREATE UNIQUE INDEX IF NOT EXISTS prompt_templates_work_key_idx
  ON prompt_templates (work_id, layer, key)
  WHERE scope = 'work';

DO $$
DECLARE
  seed RECORD;
  tpl_id uuid;
  ver_id uuid;
BEGIN
  FOR seed IN
    SELECT * FROM (VALUES
      ('L1', 'L1.system', '系统提示（主笔）', '你是小说主笔，只写当前章节；保持人物、时间线与世界观一致。'),
      ('L2', 'L2.style', '风格档案（文风）', '文风：短句为主，少用套话与总结句；对话推进情节。'),
      ('L4', 'L4.chapter_draft', '章节写作任务模板', '任务：写当前章节。'),
      ('L5', 'L5.negative', '负面清单（套话）', '负面清单：避免“总之”“综上所述”“命运的车轮”“不禁感叹”等套话。')
    ) AS t(layer, key, name, content)
  LOOP
    SELECT id INTO tpl_id FROM prompt_templates
      WHERE scope = 'global' AND layer = seed.layer AND key = seed.key LIMIT 1;
    IF tpl_id IS NULL THEN
      INSERT INTO prompt_templates (layer, key, name, scope, status)
      VALUES (seed.layer, seed.key, seed.name, 'global', 'active')
      RETURNING id INTO tpl_id;
    END IF;

    SELECT id INTO ver_id FROM prompt_versions WHERE template_id = tpl_id LIMIT 1;
    IF ver_id IS NULL THEN
      INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
      VALUES (tpl_id, 1, seed.content, encode(digest(seed.content, 'sha256'), 'hex'), 'seed')
      RETURNING id INTO ver_id;
    END IF;

    UPDATE prompt_templates SET current_version_id = ver_id, updated_at = now()
      WHERE id = tpl_id AND current_version_id IS DISTINCT FROM ver_id;
  END LOOP;
END $$;

COMMENT ON INDEX prompt_templates_global_key_idx IS 'S2-AI-02：全局模板 (layer,key) 唯一';
COMMENT ON INDEX prompt_templates_work_key_idx IS 'S2-AI-02：作品模板 (work_id,layer,key) 唯一（覆盖全局）';
