-- 0018_prompt_layers_v2.sql
-- down: 见文件末尾（文本注释；历史版本不删除，只把 current_version_id 指回上一版）
--
-- 批次 3.2 / 3.3：章纲与续写的模板 v2，走版本库**新增版本**，不动 0012/0013 播种的旧内容。
-- 口径：
--   1) 只 INSERT prompt_versions + 切 current_version_id；旧版本保留，随时可回滚；
--   2) 按 content_hash 幂等：同内容重复执行不会产生第二份版本；
--   3) 模板只描述写作任务，**不含任何合规/审核类指令**（纯净闸门 L4 只收文学套话）。
-- 表数不变（56）。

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
        '章纲生成模板（v2：七字段含章功能）',
        E'任务：为作品《{{workTitle}}》生成 {{level}} 级大纲的章纲。\n每章给这些字段：\n- chapterNo：章号\n- title：章名\n- events：核心事件（数组，按发生顺序）\n- infoGain：本章读者新获得的信息（一句话，写「知道了什么」，不写「发生了什么」）\n- hook：章末钩（一句话，必须是未解答的问题或刚出现的威胁）\n- function：本章在结构里的功能，建议值：过渡/蓄势/爆发/揭示/回收（可用更准确的词）\n- wordTarget：目标字数（整数）\n若 {{level}} 为 L0，payload 还必须含 genre/theme/centralConflict/ending/pov/pacing/lengthTarget/mainCharacters/worldHook/sellingPoint。\n上一章末尾：{{previousHook}}\n只输出 JSON：{"payload":{...},"chapters":[...]}，不写正文。'
      ),
      (
        'L4',
        'L4.continuation',
        '续写模板（v2：前情+改变+下一拍+尾巴）',
        E'任务：接着现有正文往下写 {{wordTarget}} 字，不重述前文。\n前情摘要：{{summary}}\n这场戏要改变什么：{{sceneChange}}\n下一拍要求：{{nextBeat}}\n已有正文结尾：{{tail}}\n要求：从结尾处无缝接续；人物、时间线、文风与上文一致；只写续写正文，不写标题或创作说明。'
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

-- down（人工执行，历史版本不删）：
--   把指针切回 0012/0013 播种的 v1：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v
--      WHERE v.template_id = t.id ORDER BY v.version_no ASC LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key IN ('L4.outline','L4.continuation');
--   L4.outline / L4.continuation 若是本迁移新建的模板，可直接删除：
--   DELETE FROM prompt_templates WHERE scope = 'global' AND key IN ('L4.outline','L4.continuation');
