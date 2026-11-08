-- 0039_outline_chinese_and_4000.sql
-- down（人工执行，历史版本不删）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v
--      WHERE v.template_id = t.id AND v.version_no = (
--        SELECT max(v2.version_no) FROM prompt_versions v2 WHERE v2.template_id = t.id AND v2.version_no < (
--          SELECT max(v3.version_no) FROM prompt_versions v3 WHERE v3.template_id = t.id)
--      ) LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key IN
--       ('L4.outline','L4.outline_candidates','L4.outline_refine','L4.outline_expand');
--
-- 作者两条实机反馈各对应一个真实缺口（本项目只做中文写作）：
--   1) 生成的大纲出现过整份英文——四个大纲模板此前没有任何语言要求，
--      模型在英文语料重的参考书影响下就按英文吐字段；现每份模板补一条
--      「全部字段一律用简体中文书写」的硬口径。
--   2) 章纲里 wordTarget 出现过 250——模板此前只写「目标字数（整数）」没给口径。
--      现统一为单章 4000 字：模板写死 4000，落库前再经 normalizeChapterWordTarget
--      （区间 1000–20000，越界回落 4000）兜底，正文生成的目标字数与输出预留也改读
--      本章章纲的 word_target（此前写死 3000，章纲填多少都不生效）。
-- 口径：只 INSERT prompt_versions + 切 current_version_id，旧版本保留可回滚；
--       按 content_hash 幂等；模板只描述写作任务，不含任何审核/合规类指令。表数不变（58）。

DO $$
DECLARE
  seed RECORD;
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
BEGIN
  FOR seed IN
    SELECT * FROM (VALUES
      (
        'L4',
        'L4.outline',
        '章纲生成模板（v3：单章 4000 字 + 简体中文）',
        E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲的章纲。\n每章给这些字段：\n- chapterNo：章号\n- title：章名\n- events：核心事件（数组，按发生顺序）\n- infoGain：本章读者新获得的信息（一句话，写「知道了什么」，不写「发生了什么」）\n- hook：章末钩（一句话，必须是未解答的问题或刚出现的威胁）\n- function：本章在结构里的功能，建议值：过渡/蓄势/爆发/揭示/回收（可用更准确的词）\n- wordTarget：目标字数（整数），本项目单章统一 4000 字，固定填 4000\n若 {{level}} 为 L0，payload 还必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint。\n上一章末尾：{{previousHook}}\n全部字段一律用简体中文书写（本项目只做中文写作）：章名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n只输出 JSON：{"payload":{...},"chapters":[...]}，不写正文。'
      ),
      (
        'L4',
        'L4.outline_candidates',
        '大纲候选生成模板（v2：单章 4000 字 + 简体中文）',
        E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲候选（第 {{candidateNo}}/{{candidateCount}} 个，策略：{{angle}}）。\n用户创作提示词（最高优先级）：\n{{userBrief}}\n\n参考书资料（只借鉴结构、人物功能、世界规则与文风特征；不得照搬原书情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（必须在其框架内展开；无则写“无”）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- L0：payload 必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint；chapters 输出 []。\n- L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- L2（仅当层级为 L2 时执行本行）：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。\n- 人物与专名必须属于本作品；本候选的结构差异：{{angleDirective}}'
      ),
      (
        'L4',
        'L4.outline_refine',
        '大纲修改与细化模板（v2：单章 4000 字 + 简体中文）',
        E'任务：修改并细化作品《{{workTitle}}》的 {{level}} 级大纲。\n工作模式：{{mode}}（{{modeDirective}}）\n用户修改建议（必须逐条落实；若与已确认事实冲突，在 warnings 中说明）：\n{{feedback}}\n\n当前大纲（JSON，必须作为修改基线）：\n{{currentOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（若有，必须遵守）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...],"warnings":["..."]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- 保持 {{level}} 级 schema：L0 十字段；L1 volumes（每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；L2 chapters（含 chapterNo/title/events/infoGain/hook/function/wordTarget，其中 wordTarget 固定填 4000，本项目单章统一 4000 字）。\n- 输出必须是完整大纲，不是 diff；未要求改变的内容保持原样。\n- 不得擅自新增主要人物、改变结局方向或删除既有伏笔；确实需要时写入 warnings。\n- 只补全模式只填缺失/空字段；按建议修改模式做最小改动；修改并细化模式在建议范围内补足可执行细节。'
      ),
      (
        'L4',
        'L4.outline_expand',
        '大纲展开到下一级模板（v2：单章 4000 字 + 简体中文）',
        E'任务：把作品《{{workTitle}}》的 {{sourceLevel}} 大纲展开为 {{targetLevel}} 大纲。\n用户补充建议（优先落实；没有则按上级大纲自然展开）：\n{{feedback}}\n\n上级大纲（JSON，必须遵守；人物、已定事实、结局方向以其为准）：\n{{sourceOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...],"warnings":["..."]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- 若 targetLevel 为 L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- 若 targetLevel 为 L2：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。\n- 不得新增主要人物、改变结局方向或删除上级已有关键事件/伏笔；确实需要时写入 warnings。\n- 输出必须是完整目标层级大纲，不是 diff。'
      )
    ) AS t(layer, key, name, content)
  LOOP
    SELECT id INTO tpl_id FROM prompt_templates
      WHERE scope = 'global' AND layer = seed.layer AND key = seed.key LIMIT 1;
    IF tpl_id IS NULL THEN
      INSERT INTO prompt_templates (layer, key, name, scope, status)
      VALUES (seed.layer, seed.key, seed.name, 'global', 'active')
      RETURNING id INTO tpl_id;
    END IF;

    -- 同内容已存在则复用（幂等）
    SELECT id INTO existing FROM prompt_versions
      WHERE template_id = tpl_id AND content_hash = encode(digest(seed.content, 'sha256'), 'hex')
      LIMIT 1;

    IF existing IS NULL THEN
      INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
      VALUES (
        tpl_id,
        COALESCE((SELECT max(version_no) FROM prompt_versions WHERE template_id = tpl_id), 0) + 1,
        seed.content,
        encode(digest(seed.content, 'sha256'), 'hex'),
        'seed'
      )
      RETURNING id INTO ver_id;
    ELSE
      ver_id := existing;
    END IF;

    UPDATE prompt_templates SET current_version_id = ver_id, updated_at = now()
      WHERE id = tpl_id AND current_version_id IS DISTINCT FROM ver_id;
  END LOOP;
END $$;
