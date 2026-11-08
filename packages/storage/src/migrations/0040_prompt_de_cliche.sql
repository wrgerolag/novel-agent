-- 0040_prompt_de_cliche.sql
-- down（人工执行，历史版本不删）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v
--      WHERE v.template_id = t.id AND v.version_no = (
--        SELECT max(v2.version_no) FROM prompt_versions v2 WHERE v2.template_id = t.id AND v2.version_no < (
--          SELECT max(v3.version_no) FROM prompt_versions v3 WHERE v3.template_id = t.id)
--      ) LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key IN
--       ('L2.style','L4.outline','L4.outline_candidates','L4.outline_refine','L4.outline_expand',
--        'L4.continuation','L4.suggest_next_beats','L4.suggest_add_action');
--
-- 去套路化（作者授权的两项口径变更 + 已确认的措辞收敛）：
--   1) 章末钩放宽：旧口径「必须是未解答的问题或刚出现的威胁」把每章收尾单一化，
--      现改为「未解的疑问、刚出现的变化、一个决定或情绪余韵均可」，并同步到候选/展开模板；
--   2) L2 文风去统一化：兜底「短句为主」会批量生成同质短句网文风，改为「与已有章节一致，不刻意堆短句」；
--   3) function 去节拍器：删掉「过渡/蓄势/爆发/揭示/回收」五档建议值，按本章内容选词；
--   4) 细化口径：修订 elaborate 模式补「细化不是堆反转或堆事件」；
--   5) 展开补场景差异化；续写补「冲突升级要有因果，不硬补动作」；
--   6) 下文走向补「不同的因果或代价」；补动作去掉「手、眼、身体」部位限定。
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
        'L2',
        'L2.style',
        '风格档案（文风）（去统一短句）',
        E'文风：与已有章节保持一致，不刻意堆短句；少用套话与总结句；对话与叙述都为当前场景服务。'
      ),
      (
        'L4',
        'L4.outline',
        '章纲生成模板（去公式化：章末收束与章功能）',
        E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲的章纲。\n每章给这些字段：\n- chapterNo：章号\n- title：章名\n- events：核心事件（数组，按发生顺序）\n- infoGain：本章读者新获得的信息（一句话，写「知道了什么」，不写「发生了什么」）\n- hook：章末收束（一句话，写出本章结束时停留的位置——未解的疑问、刚出现的变化、一个决定或情绪余韵均可，不用总结句）\n- function：用一两个词概括本章对主线的实际作用，按本章内容选词，不套固定节拍\n- wordTarget：目标字数（整数），本项目单章统一 4000 字，固定填 4000\n若 {{level}} 为 L0，payload 还必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint。\n上一章末尾：{{previousHook}}\n全部字段一律用简体中文书写（本项目只做中文写作）：章名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n只输出 JSON：{"payload":{...},"chapters":[...]}，不写正文。'
      ),
      (
        'L4',
        'L4.outline_candidates',
        '大纲候选生成模板（去公式化：章末收束）',
        E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲候选（第 {{candidateNo}}/{{candidateCount}} 个，策略：{{angle}}）。\n用户创作提示词（最高优先级）：\n{{userBrief}}\n\n参考书资料（只借鉴结构、人物功能、世界规则与文风特征；不得照搬原书情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（必须在其框架内展开；无则写“无”）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- L0：payload 必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint；chapters 输出 []。\n- L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- L2（仅当层级为 L2 时执行本行）：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget（hook 写本章结束时停留的位置，未解疑问、新变化、决定或情绪余韵均可）；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。\n- 人物与专名必须属于本作品；本候选的结构差异：{{angleDirective}}'
      ),
      (
        'L4',
        'L4.outline_refine',
        '大纲修改与细化模板（细化不堆反转堆事件）',
        E'任务：修改并细化作品《{{workTitle}}》的 {{level}} 级大纲。\n工作模式：{{mode}}（{{modeDirective}}）\n用户修改建议（必须逐条落实；若与已确认事实冲突，在 warnings 中说明）：\n{{feedback}}\n\n当前大纲（JSON，必须作为修改基线）：\n{{currentOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（若有，必须遵守）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...],"warnings":["..."]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- 保持 {{level}} 级 schema：L0 十字段；L1 volumes（每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；L2 chapters（含 chapterNo/title/events/infoGain/hook/function/wordTarget，其中 wordTarget 固定填 4000，本项目单章统一 4000 字）。\n- 输出必须是完整大纲，不是 diff；未要求改变的内容保持原样。\n- 不得擅自新增主要人物、改变结局方向或删除既有伏笔；确实需要时写入 warnings。\n- 只补全模式只填缺失/空字段；按建议修改模式做最小改动；修改并细化模式在建议范围内补足因果与可执行细节，细化不是堆反转或堆事件。'
      ),
      (
        'L4',
        'L4.outline_expand',
        '大纲展开到下一级模板（场景差异化）',
        E'任务：把作品《{{workTitle}}》的 {{sourceLevel}} 大纲展开为 {{targetLevel}} 大纲。\n用户补充建议（优先落实；没有则按上级大纲自然展开）：\n{{feedback}}\n\n上级大纲（JSON，必须遵守；人物、已定事实、结局方向以其为准）：\n{{sourceOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n输出要求：\n- 只输出 JSON：{"payload":{...},"chapters":[...],"warnings":["..."]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- 若 targetLevel 为 L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- 若 targetLevel 为 L2：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。\n- 展开时各章的场景、功能与目标要有差异，不连续重复同类场景或同一功能。\n- 不得新增主要人物、改变结局方向或删除上级已有关键事件/伏笔；确实需要时写入 warnings。\n- 输出必须是完整目标层级大纲，不是 diff。'
      ),
      (
        'L4',
        'L4.continuation',
        '续写模板（因果与势头）',
        E'任务：接着现有正文往下写 {{wordTarget}} 字，不重述前文。\n前情摘要：{{summary}}\n这场戏要改变什么：{{sceneChange}}\n下一拍要求：{{nextBeat}}\n已有正文结尾：{{tail}}\n要求：从结尾处无缝接续；人物、时间线、文风与上文一致；顺着上文当下的势头写，冲突升级要有因果，不硬补动作；只写续写正文，不写标题或创作说明。'
      ),
      (
        'L4',
        'L4.suggest_next_beats',
        '下文走向建议模板（因果差异）',
        E'任务：为下面这段正文想 3 个**不同的**下文走向，每个一句话，必须是一个具体事件；三个走向要有不同的因果或代价，不是同一件事的三种说法，不写气氛描写。\n上文：{{context}}\n当前片段：{{selection}}\n只输出 JSON：{"items":["走向1","走向2","走向3"]}，不写正文，不解释。'
      ),
      (
        'L4',
        'L4.suggest_add_action',
        '补动作建议模板（贴合情境）',
        E'任务：给下面这句台词补一个贴合当下情境的具体动作，动作要能带出人物此刻的状态，不改台词本身。\n上文：{{context}}\n原句：{{selection}}\n只输出 JSON：{"items":["带动作的版本1","带动作的版本2"]}。'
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
