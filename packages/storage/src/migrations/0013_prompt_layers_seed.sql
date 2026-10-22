-- 0013_prompt_layers_seed.sql
-- down: DELETE FROM prompt_templates WHERE scope='global' AND key IN ('L3.samples','L6.detection','L7.eval');
--
-- S2-UI-02：管理页要求 L1–L7 七层都能查看版本/对比/回滚。
-- 0012 只播种了生成实际使用的 L1/L2/L4/L5；这里补齐 L3/L6/L7（占位默认内容，用户可改）。
-- 表数不变（55）。

DO $$
DECLARE
  seed RECORD;
  tpl_id uuid;
  ver_id uuid;
BEGIN
  FOR seed IN
    SELECT * FROM (VALUES
      ('L3', 'L3.samples', '风格样本（few-shot）', '样本层：每段 200–800 字，2–5 段；只放原句，不写解释。'),
      ('L6', 'L6.detection', '文风检测规则', '检测规则：句长变异系数、4-gram 重复率、负面清单命中；只改语言不改剧情。'),
      ('L7', 'L7.eval', '真人感盲评模板', '评测层：盲评 n≥100、点估计 ≥60% 且 Wilson CI 下限 ≥50%、重测 κ≥0.6。')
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

COMMENT ON TABLE prompt_versions IS 'S2-AI-02/UI-02：不可变版本；改模板=新版本，回滚=切 current_version_id';
