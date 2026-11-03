-- 0033_outline_candidate_prompt.sql
-- down（人工执行）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v WHERE v.template_id = t.id ORDER BY v.version_no ASC LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key = 'L4.outline_candidates';
--   若本迁移新建了模板，可直接 DELETE FROM prompt_templates WHERE scope='global' AND key='L4.outline_candidates';
--
-- 大纲候选生成模板（v1）：与 packages/prompt-kit/src/templates/l1-l5.ts 的
-- L4_OUTLINE_CANDIDATES_TEMPLATE_V1 逐字一致；库里有模板走库，没有回落内置常量。
-- 口径：只描述写作任务与参考书借鉴边界，不含任何审核/合规类指令。表数不变（58）。
DO $$
DECLARE
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
  tpl_content text := E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲候选（第 {{candidateNo}}/{{candidateCount}} 个，策略：{{angle}}）。\n用户创作提示词（最高优先级）：\n{{userBrief}}\n\n参考书资料（只借鉴结构、人物功能、世界规则与文风特征；不得照搬原书情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（必须在其框架内展开；无则写“无”）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...]}，不写解释或 Markdown 围栏。\n- L0：payload 必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint；chapters 输出 []。\n- L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- L2（仅当层级为 L2 时执行本行）：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget；payload 输出 {}。\n- 人物与专名必须属于本作品；本候选的结构差异：{{angleDirective}}';
BEGIN
  SELECT id INTO tpl_id FROM prompt_templates
    WHERE scope = 'global' AND layer = 'L4' AND key = 'L4.outline_candidates' LIMIT 1;
  IF tpl_id IS NULL THEN
    INSERT INTO prompt_templates (layer, key, name, scope, status)
    VALUES ('L4', 'L4.outline_candidates', '大纲候选生成模板', 'global', 'active')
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
