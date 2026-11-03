-- 0037_outline_expand_prompt.sql
-- down（人工执行）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v WHERE v.template_id = t.id ORDER BY v.version_no ASC LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key = 'L4.outline_expand';
--   若本迁移新建了模板，可直接 DELETE FROM prompt_templates WHERE scope='global' AND key='L4.outline_expand';
--
-- 大纲展开模板（v1）：与 packages/prompt-kit/src/templates/l1-l5.ts 的
-- L4_OUTLINE_EXPAND_TEMPLATE_V1 逐字一致；库里有模板走库，没有回落内置常量。
-- 口径：只描述 L0→L1 / L1→L2 的同作展开任务，不含任何审核/合规类指令。表数不变（58）。
DO $$
DECLARE
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
  tpl_content text := E'任务：把作品《{{workTitle}}》的 {{sourceLevel}} 大纲展开为 {{targetLevel}} 大纲。\n用户补充建议（优先落实；没有则按上级大纲自然展开）：\n{{feedback}}\n\n上级大纲（JSON，必须遵守；人物、已定事实、结局方向以其为准）：\n{{sourceOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...],"warnings":["..."]}，不写解释或 Markdown 围栏。\n- 若 targetLevel 为 L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- 若 targetLevel 为 L2：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget；payload 输出 {}。\n- 不得新增主要人物、改变结局方向或删除上级已有关键事件/伏笔；确实需要时写入 warnings。\n- 输出必须是完整目标层级大纲，不是 diff。';
BEGIN
  SELECT id INTO tpl_id FROM prompt_templates
    WHERE scope = 'global' AND layer = 'L4' AND key = 'L4.outline_expand' LIMIT 1;
  IF tpl_id IS NULL THEN
    INSERT INTO prompt_templates (layer, key, name, scope, status)
    VALUES ('L4', 'L4.outline_expand', '大纲展开到下一级模板', 'global', 'active')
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
