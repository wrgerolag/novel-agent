-- 0069_prompt_l2_v2.sql
-- P1-1：给 L2.style 增加 v2 版本——把 v1 里「对话占比；比喻密度」「成语密度；叙事视角」
--       两两合并的行拆成一行一项，语义不变，只为了让风格卡能只摘掉它接管的那一项。
--
-- 为什么必须拆：`applyPresetOverridesToL2` 按「段」摘除（一行内以「；」分隔的单元），
-- v1 的合并行会让「番茄短句流覆盖对话占比」时把比喻密度一起摘掉，而卡又没给比喻配额。
--
-- 止损与 0068 一致：**只插版本，不切 current_version_id**。v1 仍是全局当前版本，
-- 所有已有作品的生成提示词逐字不变；要启用 v2 走设置页版本历史或
-- `pnpm tsx ops/prompt-l1-rollout.ts --work-id=<uuid> --target=dev`（同一条灰度通道）。
-- down（人工执行，历史版本不删）：
--   UPDATE prompt_templates SET current_version_id = (
--     SELECT id FROM prompt_versions WHERE template_id = prompt_templates.id
--      AND version_no = 1 LIMIT 1
--   ) WHERE scope = 'global' AND key = 'L2.style';
--
-- v2 正文与 `packages/prompt-kit/src/templates/l1-l5.ts` 的 L2_STYLE_TEMPLATE_V2
-- 逐字一致（registry-parity 测试会守这条）；不含任何审核/合规/敏感词/过滤指令。
-- 表数不变，schema_migrations 只增一行。

DO $$
DECLARE
  tpl_id uuid;
  ver_id uuid;
  existing uuid;
  seed_content text := $tpl$写作风格（同一作品内稳定）：
- 平均句长 {{avgSentenceLen}} 字；句长变异系数不低于 {{sentenceCv}}。
- 对话占比 {{dialogueRatio}}。
- 比喻密度 {{metaphorDensity}}。
- 成语密度 {{idiomDensity}}。
- 叙事视角 {{pov}}。
- 段落节奏：{{paragraphRhythm}}。
节奏要有起伏：段落有长有短，细节有密有疏——重要场景写足，过渡处允许一笔带过；连续几段长短相近、密度相同就是失败。
以上量化特征是整体校准参考，用来把握倾向即可，不逐句凑指标，不追加额外文风说明。$tpl$;
BEGIN
  SELECT id INTO tpl_id FROM prompt_templates
    WHERE scope = 'global' AND layer = 'L2' AND key = 'L2.style' LIMIT 1;
  IF tpl_id IS NULL THEN
    RAISE EXCEPTION '0069: 全局 L2.style 模板不存在，拒绝静默新建';
  END IF;

  -- 按内容哈希幂等：重跑不会造出重复版本。
  SELECT id INTO existing FROM prompt_versions
    WHERE template_id = tpl_id
      AND content_hash = encode(digest(seed_content, 'sha256'), 'hex')
    LIMIT 1;

  IF existing IS NULL THEN
    INSERT INTO prompt_versions (template_id, version_no, content, content_hash, created_by)
    VALUES (
      tpl_id,
      COALESCE((SELECT max(version_no) FROM prompt_versions WHERE template_id = tpl_id), 0) + 1,
      seed_content,
      encode(digest(seed_content, 'sha256'), 'hex'),
      'seed'
    )
    RETURNING id INTO ver_id;
  END IF;

  -- 注意：这里没有 UPDATE prompt_templates.current_version_id，是刻意的灰度止损。
END $$;
