-- 0071_outline_json_skeleton_v2.sql
-- down（ops/db-rollback.ts --to=70 --execute --yes）：
--   把 4 个大纲模板的 current_version_id 指回上一版本，再删掉本迁移插入的最新版本；
--   若作者已切到别的版本则不动。历史版本永远保留。
--
-- 3b（打磨路线 §3b）：四个大纲模板的「只输出 JSON」示例从 {"payload":{...}} 改成
-- 合法 JSON {"payload":{},"chapters":[]}（refine/expand 另含 "warnings":[]）。
-- 背景：35B/9B 级模型偶尔会把示例里的 {...} 原样抄进输出，{"payload":{...}} 不是合法 JSON，
-- 抽取器直接判 E_JSON_MISSING；示例本身合法后，照抄也能被解析。
-- 语义零变化：只改示例行，字段清单/L0 骨架/字数口径一字未动。
-- 口径：INSERT prompt_versions + 切 current_version_id，旧版本保留可回滚；按 content_hash 幂等。
-- 表数不变（仅数据行）。

-- +down
-- UPDATE prompt_templates t SET current_version_id = (
--   SELECT v.id FROM prompt_versions v
--    WHERE v.template_id = t.id AND v.version_no = (
--      SELECT max(v2.version_no) FROM prompt_versions v2 WHERE v2.template_id = t.id AND v2.version_no < (
--        SELECT max(v3.version_no) FROM prompt_versions v3 WHERE v3.template_id = t.id)
--    ) LIMIT 1
-- ) WHERE t.scope = 'global' AND t.key IN ('L4.outline', 'L4.outline_candidates', 'L4.outline_refine', 'L4.outline_expand');
-- DELETE FROM prompt_versions pv
--  USING prompt_templates t
--  WHERE pv.template_id = t.id
--    AND t.scope = 'global' AND t.key IN ('L4.outline', 'L4.outline_candidates', 'L4.outline_refine', 'L4.outline_expand')
--    AND pv.version_no = (SELECT max(version_no) FROM prompt_versions WHERE template_id = t.id)
--    AND (t.current_version_id IS NULL OR t.current_version_id <> pv.id);
-- -down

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
        '章纲生成模板',
        E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲的章纲。\n每章给这些字段：\n- chapterNo：章号\n- title：章名\n- events：核心事件（数组，按发生顺序）\n- infoGain：本章读者新获得的信息（一句话，写「知道了什么」，不写「发生了什么」）\n- hook：章末收束（一句话，写出本章结束时停留的位置——未解的疑问、刚出现的变化、一个决定或情绪余韵均可，不用总结句）\n- function：用一两个词概括本章对主线的实际作用，按本章内容选词，不套固定节拍\n- wordTarget：目标字数（整数），本项目单章统一 4000 字，固定填 4000\n若 {{level}} 为 L0，payload 还必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint（lengthTarget 写全书总字数；mainCharacters 为 {"name","role","description"} 数组）。\n上一章末尾：{{previousHook}}\n全部字段一律用简体中文书写（本项目只做中文写作）：章名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n只输出 JSON：{"payload":{},"chapters":[]}，不写正文。'
      ),
      (
        'L4',
        'L4.outline_candidates',
        '大纲候选生成模板（L0 JSON 骨架）',
        E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲候选（第 {{candidateNo}}/{{candidateCount}} 个，策略：{{angle}}）。\n用户创作提示词（最高优先级）：\n{{userBrief}}\n\n参考书资料（只借鉴结构、人物功能、世界规则与文风特征；不得照搬原书情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（必须在其框架内展开；无则写“无”）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{},"chapters":[]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- L0：payload 必须含以下十个字段，一个都不能少，chapters 输出 []。输出形状照抄（值换成你的内容）：\n  {"payload":{"genre":"","theme":"","centralConflict":"","ending":"","pov":"","pacing":"","lengthTarget":"","mainCharacters":[{"name":"","role":"","description":""}],"worldHook":"","sellingPoint":""},"chapters":[]}\n  lengthTarget 写全书总字数（如「100–150 万字」），不是单章字数；mainCharacters 至少两人；除 mainCharacters 外每个字段都写一段中文。\n- L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- L2（仅当层级为 L2 时执行本行）：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget（hook 写本章结束时停留的位置，未解疑问、新变化、决定或情绪余韵均可）；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。\n- 人物与专名必须属于本作品；本候选的结构差异：{{angleDirective}}'
      ),
      (
        'L4',
        'L4.outline_refine',
        '大纲修改与细化模板（L0 JSON 骨架）',
        E'任务：修改并细化作品《{{workTitle}}》的 {{level}} 级大纲。\n工作模式：{{mode}}（{{modeDirective}}）\n用户修改建议（必须逐条落实；若与已确认事实冲突，在 warnings 中说明）：\n{{feedback}}\n\n当前大纲（JSON，必须作为修改基线）：\n{{currentOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n上一级已确认大纲（若有，必须遵守）：\n{{parentOutline}}\n\n输出要求：\n- 只输出 JSON：{"payload":{},"chapters":[],"warnings":[]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- 保持 {{level}} 级 schema：L0 必须十个字段齐全（形状：{"payload":{"genre":"","theme":"","centralConflict":"","ending":"","pov":"","pacing":"","lengthTarget":"","mainCharacters":[{"name":"","role":"","description":""}],"worldHook":"","sellingPoint":""},"chapters":[]}，lengthTarget 为全书总字数）；L1 volumes（每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；L2 chapters（含 chapterNo/title/events/infoGain/hook/function/wordTarget，其中 wordTarget 固定填 4000，本项目单章统一 4000 字）。\n- 输出必须是完整大纲，不是 diff；未要求改变的内容保持原样。\n- 不得擅自新增主要人物、改变结局方向或删除既有伏笔；确实需要时写入 warnings。\n- 只补全模式只填缺失/空字段；按建议修改模式做最小改动；修改并细化模式在建议范围内补足因果与可执行细节，细化不是堆反转或堆事件。'
      ),
      (
        'L4',
        'L4.outline_expand',
        '大纲展开模板（L0 JSON 骨架）',
        E'任务：把作品《{{workTitle}}》的 {{sourceLevel}} 大纲展开为 {{targetLevel}} 大纲。\n用户补充建议（优先落实；没有则按上级大纲自然展开）：\n{{feedback}}\n\n上级大纲（JSON，必须遵守；人物、已定事实、结局方向以其为准）：\n{{sourceOutline}}\n\n参考书资料（只借鉴结构、人物功能、世界规则；不得照搬情节、专名或原句）：\n{{referenceDigest}}\n\n参考书片段（只作结构与氛围参考，不得整段复写）：\n{{referenceExcerpts}}\n\n输出要求：\n- 只输出 JSON：{"payload":{},"chapters":[],"warnings":[]}，不写解释或 Markdown 围栏。\n- 全部字段一律用简体中文书写（本项目只做中文写作）：书名、章名、卷名、事件、信息增量、钩子、章功能都不得写成英文，专有名词没有中文通行写法时用中文表述。\n- 若 targetLevel 为 L1：payload 必须含 volumes（数组，每卷含 no/title/coreEvent/chapterFrom/chapterTo/goal）；chapters 输出 []。\n- 若 targetLevel 为 L2：chapters 输出 {{chapterCount}} 章，每章含 chapterNo/title/events/infoGain/hook/function/wordTarget；wordTarget 固定填 4000（本项目单章统一 4000 字）；payload 输出 {}。\n- 展开时各章的场景、功能与目标要有差异，不连续重复同类场景或同一功能。\n- 不得新增主要人物、改变结局方向或删除上级已有关键事件/伏笔；确实需要时写入 warnings。\n- 输出必须是完整目标层级大纲，不是 diff。'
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
