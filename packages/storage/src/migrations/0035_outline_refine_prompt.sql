-- 0035_outline_refine_prompt.sql
-- down（人工执行）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v WHERE v.template_id = t.id ORDER BY v.version_no ASC LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key = 'L4.outline_refine';
--   若本迁移新建了模板，可直接 DELETE FROM prompt_templates WHERE scope='global' AND key='L4.outline_refine';
--
-- 大纲修订模板（v1）：与 packages/prompt-kit/src/templates/l1-l5.ts 的
-- L4_OUTLINE_REFINE_TEMPLATE_V1 逐字一致；库里有模板走库，没有回落内置常量。
-- 口径：只描述同层级修改/细化任务，不含任何审核/合规类指令。表数不变（58）。
DO $$
DECLARE
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
  tpl_content text := E'任务：修改并细化作品《{{workTitle}}》的 {{level}} 级大纲。\n工作模式：{{mode}}（{{modeDirective}}）\n用户修改建议（必须逐条落实；若与已确认事实冲突，在 warnings 中说明）：\n{{feedback}}\n\n当前大纲（JSON，必须作为修改基线）：\n{{currentOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（若有，必须遵守）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...],"warnings":["..."]}，不写解释或 Markdown 围栏。\n- 保持 {{level}} 级 schema：L0 十字段；L1 volumes（每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；L2 chapters（含 chapterNo/title/events/infoGain/hook/function/wordTarget）。\n- 输出必须是完整大纲，不是 diff；未要求改变的内容保持原样。\n- 不得擅自新增主要人物、改变结局方向或删除既有伏笔；确实需要时写入 warnings。\n- 只补全模式只填缺失/空字段；按建议修改模式做最小改动；修改并细化模式在建议范围内补足可执行细节。';
BEGIN
  SELECT id INTO tpl_id FROM prompt_templates
    WHERE scope = 'global' AND layer = 'L4' AND key = 'L4.outline_refine' LIMIT 1;
  IF tpl_id IS NULL THEN
    INSERT INTO prompt_templates (layer, key, name, scope, status)
    VALUES ('L4', 'L4.outline_refine', '大纲修改与细化模板', 'global', 'active')
    RETURNING id INTO tpl_id;
  END IF;

  SELECT id INTO existing FROM prompt_versions
    WHERE template_id = tpl_id AND content_hash = encode(digest(tpl_content, 'sha256'), 'hex')
    LIMIT 1;

  IF existing IS NULL THEN
    INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
    VALUES (
      tpl_id,
      COALESCE((SELECT max(version_no) FROM prompt_versions WHERE template_id = tpl_id), 0) + 1,
      tpl_content,
      encode(digest(tpl_content, 'sha256'), 'hex'),
      'seed'
    )
    RETURNING id INTO ver_id;
  ELSE
    ver_id := existing;
  END IF;

  UPDATE prompt_templates SET current_version_id = ver_id, updated_at = now()
    WHERE id = tpl_id AND current_version_id IS DISTINCT FROM ver_id;
END $$;
