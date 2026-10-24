-- 0019_prompt_suggest_templates.sql
-- down（人工执行）：DELETE FROM prompt_templates WHERE scope='global' AND key LIKE 'L4.suggest_%';
--
-- 批次 5.3：局部建议的三个 L4 子模板（下文走向 / 重写对话 / 补动作）。
-- 与 `packages/prompt-kit/src/templates/l1-l5.ts` 的 `L4_SUGGEST_TEMPLATES` 逐字一致：
-- 库里有模板走库，没有就回落内置常量。
-- 口径：只描述写作任务，**不含任何合规/审核类指令**；输出统一 JSON `{"items":[...]}`。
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
        'L4.suggest_next_beats',
        '局部建议：下文走向',
        E'任务：为下面这段正文想 3 个**不同的**下文走向，每个一句话，必须是一个具体事件，不写气氛描写。\n上文：{{context}}\n当前片段：{{selection}}\n只输出 JSON：{"items":["走向1","走向2","走向3"]}，不写正文，不解释。'
      ),
      (
        'L4.suggest_rewrite_dialogue',
        '局部建议：重写这句对话',
        E'任务：重写下面这句对话，保留信息与人物立场，只改说法与节奏，不要加旁白。\n上文：{{context}}\n原句：{{selection}}\n只输出 JSON：{"items":["改写1","改写2"]}。'
      ),
      (
        'L4.suggest_add_action',
        '局部建议：这句加动作',
        E'任务：给下面这句台词补一个具体动作（手、眼、身体），不改台词本身。\n上文：{{context}}\n原句：{{selection}}\n只输出 JSON：{"items":["带动作的版本1","带动作的版本2"]}。'
      )
    ) AS t(key, name, content)
  LOOP
    SELECT id INTO tpl_id FROM prompt_templates
      WHERE scope = 'global' AND layer = 'L4' AND key = seed.key LIMIT 1;
    IF tpl_id IS NULL THEN
      INSERT INTO prompt_templates (layer, key, name, scope, status)
      VALUES ('L4', seed.key, seed.name, 'global', 'active')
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
