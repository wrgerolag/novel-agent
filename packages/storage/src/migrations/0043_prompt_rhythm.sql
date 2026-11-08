-- 0043_prompt_rhythm.sql
-- down（人工执行，历史版本不删）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v
--      WHERE v.template_id = t.id AND v.version_no = (
--        SELECT max(v2.version_no) FROM prompt_versions v2 WHERE v2.template_id = t.id AND v2.version_no < (
--          SELECT max(v3.version_no) FROM prompt_versions v3 WHERE v3.template_id = t.id)
--      ) LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key = 'L2.style';
--
-- 给 L2 文风层补「句长节奏」的正向锚（2026-11-04，作者实测：短句偏多、一眼是 AI）。
-- 历史链路：0012 播种的 L2 明写「文风：短句为主」→ 0040 删掉这句改成「不刻意堆短句」，
-- 但只剩下否定式约束，模型仍倾向把每句都切成十几字；同期 L5 清单里还有
-- 「避免人物对话全部用完整句」这类纯否定，进一步强化碎片化。
-- 本迁移只给一条可执行的正面落点（长短句如何随场景分配），不追加任何审核/合规类指令，
-- 表数不变、旧版本保留可回滚；按 content_hash 幂等，指针用 IS DISTINCT FROM 守卫。
-- 注意：迁移只追加，绝不插入已存在编号之前（0039~0042 都绝对赋值 current_version_id）。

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
        '风格档案（文风）（句长节奏正向锚）',
        E'文风：与已有章节保持一致。句长随场景走：动作与对话密集处可以短，铺陈、心理与景物处要有承得住气息的长句；一段之内长短交替，不要让连续五句以上都落在同一个长度区间。不刻意堆短句，也不把每句都写成长句；少用套话与总结句；对话与叙述都为当前场景服务。'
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
