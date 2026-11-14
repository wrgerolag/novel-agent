-- 0056_l2_uniformity.sql
-- down（人工执行，历史版本不删）：
--   UPDATE prompt_templates t SET current_version_id = (
--     SELECT v.id FROM prompt_versions v
--      WHERE v.template_id = t.id AND v.version_no = (
--        SELECT max(v2.version_no) FROM prompt_versions v2 WHERE v2.template_id = t.id AND v2.version_no < (
--          SELECT max(v3.version_no) FROM prompt_versions v3 WHERE v3.template_id = t.id)
--      ) LIMIT 1
--   ) WHERE t.scope = 'global' AND t.key = 'L2.style';
--
-- L2 文风层追加「均匀性即失败」条款（2026-11-08，来源：Lorn《去AI味重写》
-- 九大结构指纹之一「节奏全程匀速」：段落长度、细节密度任何一项过于均匀
-- 都是 AI 高风险信号）。在 0043 句长节奏正向锚的基础上追加两处可执行约束：
-- 段落/密度要有起伏；比喻限额 + 感受由人物自己承担。
-- 与 server/chapter/runtime.ts 的 L2 兜底文案逐字一致（两处不能漂移）；
-- 不追加任何审核/合规类指令，表数不变、旧版本保留可回滚。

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
        E'文风：与已有章节保持一致。句长随场景走：动作与对话密集处可以短，铺陈、心理与景物处要有承得住气息的长句；一段之内长短交替，不要让连续五句以上都落在同一个长度区间。不刻意堆短句，也不把每句都写成长句；少用套话与总结句；对话与叙述都为当前场景服务。\n节奏要有起伏：段落有长有短，细节有密有疏——重要场景写足，过渡处允许一笔带过；连续几段长短相近、密度相同就是失败。比喻每章至多两处，从本章的人物与物件里取；感受由人物自己承担，不让抽象名词替他行动。'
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
